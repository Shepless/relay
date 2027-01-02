// Lead's project-local tools (pipeline and ops) against a real `project.db`, a real git repository and a real records
// folder; only the host across the IPC hop is answered here.
import { BlobStore, openProjectDatabase, writeSetup } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { rmSync, existsSync, mkdirSync, writeFileSync, readFileSync, mkdtempSync, symlinkSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi, describe } from 'vitest';
import { commit, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { MergeQueue } from '../../src/index';
import { PipelineCoordinator } from '../../src/pipeline/coordinator';
import { scriptedAdapters } from '../_helpers/pipeline';
import { VITEST_FAILED } from '../_helpers/run-command';
import { chatHandlers } from '../../src/views/chat-handlers';
import { projectHandlers } from '../../src/views/project-handlers';
import { ChatQueue } from '../../src/views/chat-queue';
import { ChatReads } from '../../src/views/chat-reads';
import { ChatWrites } from '../../src/views/chat-writes';
import { inboxHeadSource } from '../../src/views/inbox';
import type { LeaseClient } from '../../src/views/session';
import { composeTools } from '../../src/tools/actions';
import { readActiveDispatches } from '../../src/tools/active-dispatches';
import { opsTools } from '../../src/tools/ops-tools';
import { RemoteJobError } from '../../src/pipeline/remote-jobs';
import type { RemoteJobs } from '../../src/pipeline/remote-jobs';
import { pipelineTools, type HostCall } from '../../src/tools/pipeline-tools';
import type { ToolCaller, ToolHandler } from '../../src/tools/server';
import { TestsJobs, clipOutput } from '../../src/tools/tests-jobs';
import { tmpdir } from 'node:os';
import { assertSavedRecord, keepRecord, projectFileLocation, projectUploadsDir } from '../../src/tools/records';

const M1 = '00000000-0000-4000-8000-0000000000a1';
const M2 = '00000000-0000-4000-8000-0000000000a2';
const [S1, S2, S3] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
const LEAD = '00000000-0000-4000-8000-00000000000f';
const lead: ToolCaller = { role: 'lead', sessionId: LEAD, dispatchId: null };
const NO_SNAPSHOTS = { workflows: null, agents: null, quota: null, config: null };

const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A project over a fresh repository: milestones M1 (slices S1, S2) and M2 (S3), the Lead chat on claude/opus, and a check command. */
function project() {
  const { root, repo, cleanup } = tempRepo();
  cleanups.push(cleanup);
  const conn = openProjectDatabase(join(root, 'project.db'), () => 1);
  cleanups.push(() => conn.db.close());
  conn.db.exec(`INSERT INTO milestones (id, code, title, position, created_at, updated_at) VALUES ('${M1}', 'M1', 'Engine', 1, 1, 1), ('${M2}', 'M2', 'Web', 2, 1, 1);
    INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, created_at, updated_at) VALUES
      ('${S1}', '${M1}', 'One', 1, 'docs', 'docs', 1, 1), ('${S2}', '${M1}', 'Two', 2, 'docs', 'docs', 1, 1), ('${S3}', '${M2}', 'Three', 1, 'docs', 'docs', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, is_primary_lead, state, created_at, updated_at) VALUES ('${LEAD}', 'Lead', 'claude', 'opus', 1, 'idle', 1, 1);
    INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test -f shared.txt');`);
  const blobs = new BlobStore(join(root, 'blobs'));
  return { root, repo, conn, blobs, recordsDir: join(root, 'records'), worktrees: testWorktrees(conn, root, repo) };
}

/** The host across the IPC hop: its server status, each call kept. */
function host(): { call: HostCall; calls: unknown[] } {
  const calls: unknown[] = [];
  const call: HostCall = (request) => {
    calls.push(request);
    return Promise.resolve({ version: '3.0.0', uptimeMs: 5, updateAvailable: null, diskFreeBytes: 1 });
  };
  return { call, calls };
}

const call = (tools: Record<string, ToolHandler>, name: string, args: Record<string, unknown> = {}, caller: ToolCaller = lead): Promise<unknown> =>
  Promise.resolve().then(() => tools[name]?.(args, caller));
const row = (conn: ReturnType<typeof openProjectDatabase>, sql: string, ...params: string[]): unknown => conn.prepare(sql).get(...params);

test('the pipeline tools work the real pipeline, roadmap, settings, chats and check through their own procedures', async () => {
  const { conn, blobs, repo, recordsDir, worktrees } = project();
  const { adapters } = scriptedAdapters({ build: ['hang'] });
  const pipeline = new PipelineCoordinator({
    conn, steps: adapters, worktrees, snapshots: () => NO_SNAPSHOTS, settled: () => Promise.resolve(),
    mergeQueue: new MergeQueue({ conn, worktrees, retest: () => Promise.resolve({ passed: true, summary: 'passed' }) }),
    release: { notes: () => Promise.resolve({ notes: '', version: '1' }), check: () => Promise.resolve(), publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) } },
  });
  cleanups.push(() => pipeline.close());
  const queue = new ChatQueue(conn, blobs, () => 5);
  const chats = chatHandlers(new ChatReads(conn, (hash) => blobs.read(hash)), new ChatWrites(conn, queue, () => 5), queue);
  const { call: hostCall, calls } = host();
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: pipeline.handlers, chats, host: hostCall, now: () => 7 }));
  const sliceState = (id: string) => row(conn, 'SELECT state FROM slices WHERE id = ?', id);

  // Building queues the slice; marking it not done puts it back; stopping and trying again reach the coordinator too.
  expect(await call(tools, 'slice_run', { action: 'build', sliceId: S1 })).toEqual({ queued: [S1] });
  expect(sliceState(S1)).toEqual({ state: 'queued' });
  await call(tools, 'slice_run', { action: 'put_back', sliceId: S1, reason: 'Plan changed' });
  expect(sliceState(S1)).toEqual({ state: 'planned' });
  expect(await call(tools, 'slice_run', { action: 'build', milestoneId: M1 })).toEqual({ queued: [S1, S2] });
  await call(tools, 'slice_run', { action: 'stop', sliceId: S2 });
  await expect(call(tools, 'slice_run', { action: 'retry', milestoneId: M2 })).resolves.toEqual({ ok: true });
  await expect(call(tools, 'slice_run', { action: 'revert', sliceId: S3 })).rejects.toThrow();
  await expect(call(tools, 'slice_run', { action: 'build', sliceId: S1, milestoneId: M1 })).rejects.toThrow('either sliceId or milestoneId');
  // With neither id, whenReady builds every ready slice of the project, as the Work screen's Build ready does.
  await expect(call(tools, 'slice_run', { action: 'build' })).rejects.toThrow('whenReady: true to build every ready slice of the project');
  await call(tools, 'slice_run', { action: 'put_back', sliceId: S1, reason: 'Again' });
  expect(await call(tools, 'slice_run', { action: 'build', whenReady: true })).toEqual({ queued: [S1, S2, S3] });
  for (const sliceId of [S2, S3]) await call(tools, 'slice_run', { action: 'put_back', sliceId, reason: 'Moving it' });

  // Only a planned slice moves: S1, still queued, is put back first.
  await call(tools, 'slice_run', { action: 'put_back', sliceId: S1, reason: 'Moving it' });
  // A slice moved into M2 after S3, then to the front of M1's end: both milestones are re-numbered in one transaction.
  expect(await call(tools, 'slice', { action: 'move', sliceId: S1, milestoneId: M2, afterSliceId: S3 })).toEqual({ sliceId: S1, milestoneId: M2, position: 2 });
  await call(tools, 'slice', { action: 'move', sliceId: S2, milestoneId: M2, afterSliceId: S3 });
  expect(conn.prepare(`SELECT id, position FROM slices WHERE milestone_id = ? ORDER BY position`).all(M2)).toEqual([{ id: S3, position: 1 }, { id: S2, position: 2 }, { id: S1, position: 3 }]);
  await expect(call(tools, 'slice', { action: 'move', sliceId: S1, milestoneId: M1, afterSliceId: S3 })).rejects.toThrow('is not in milestone');

  // The check runs on the repository (a slice never built runs there too), and the project's run becomes HEAD's baseline.
  const tests = await call(tools, 'tests_run') as { results: { passed: boolean; where: string }[] };
  expect(tests.results).toMatchObject([{ passed: true, where: 'project', sliceId: null }]);
  expect(row(conn, 'SELECT commit_id AS commitId, outcome FROM baselines')).toEqual({ commitId: sh(repo, 'rev-parse', 'HEAD'), outcome: 'passed' });
  expect(await call(tools, 'tests_run', { sliceId: S3 })).toMatchObject({ results: [{ sliceId: S3, passed: true }] });
  expect(conn.prepare('SELECT slice_id AS sliceId, outcome FROM check_runs ORDER BY id').all()).toEqual([{ sliceId: null, outcome: 'passed' }, { sliceId: S3, outcome: 'passed' }]);

  await expect(call(tools, 'project', { action: 'house_rules', scope: 'project', content: 'Old' })).rejects.toThrow('no action');
  await expect(call(tools, 'project', { action: 'setup', setup: 'fix', setupItemId: 'rules', value: 'Old' })).rejects.toThrow('setupItemId');
  await expect(call(tools, 'project', { action: 'save_host_standards', expectedRev: 0, rows: [{ do: ' ', dont: 'Repeat' }] })).rejects.toThrow();
  expect(calls).toEqual([]);

  // The set-up items: the release item fixed through the deployment binding, the check and the Living Docs.
  await call(tools, 'project', { action: 'setup', setup: 'fix', setupItemId: 'release', value: 'npm publish' });
  expect(row(conn, "SELECT integration_key AS key, config_json AS config FROM project_integrations WHERE area = 'deployment'"))
    .toEqual({ key: 'relay', config: '{"mode":"command","command":"npm publish"}' });
  await call(tools, 'project', { action: 'setup', setup: 'not_now', setupItemId: 'docs' });
  await call(tools, 'project', { action: 'setup', setup: 'note', setupItemId: 'docs', value: 'After M2' });
  const setup = await call(tools, 'project', { action: 'setup', setup: 'fix', setupItemId: 'check', value: 'true' }) as { items: unknown[] };
  expect(setup.items).toEqual([
    { id: 'check', title: 'The project check', done: true, state: null, note: null, checks: [{ cwd: '.', command: 'true' }] },
    { id: 'release', title: 'How the project is released', done: true, state: null, note: null, source: 'saved', problem: null,
      delivery: { deliveryMode: 'direct', prMergeMode: 'manual', milestoneMergeMode: 'direct', releasePolicy: 'manual', autoPush: true, byItself: false, pullRequests: false } },
    { id: 'docs', title: 'Living Docs', done: false, state: 'not_now', note: 'After M2' },
  ]);
  await call(tools, 'project', { action: 'setup', setup: 'forget', setupItemId: 'docs' });
  expect(row(conn, "SELECT count(*) AS n FROM standing_consents WHERE key LIKE 'setup:%'")).toEqual({ n: 0 });

  // Chats: listed and read through the chat procedures (a worker's are steered and stopped below); a need one raised dismissed.
  expect(((await call(tools, 'chat', { action: 'list' })) as { chats: { sessionId: string }[] }).chats.map((chat) => chat.sessionId)).toEqual([LEAD]);
  expect(await call(tools, 'chat', { action: 'read', chatIds: [LEAD] })).toMatchObject({ results: [{ chat: LEAD, result: { items: [] } }] });
  // Sending posts a new message to the chat as the owner's message box does: queued as its next turn.
  expect(await call(tools, 'chat', { action: 'send', chatIds: [LEAD], text: 'Carry on' })).toEqual({ results: [{ chat: LEAD, result: { ok: true } }] });
  expect(row(conn, "SELECT count(*) AS n FROM turns WHERE session_id = ?", LEAD)).toEqual({ n: 1 });
  conn.db.exec(`UPDATE sessions SET state = 'needs_user' WHERE id = '${LEAD}'`);
  expect(await call(tools, 'chat', { action: 'dismiss_need', chatIds: [LEAD] })).toEqual({ dismissed: 1 });
  expect(row(conn, 'SELECT state FROM sessions WHERE id = ?', LEAD)).toEqual({ state: 'idle' });
});

/** What `git.diff` answers the ops tools: the call it was given. */
const diff = vi.fn((input: unknown) => Promise.resolve({ asked: input } as never));

test('the ops tools read and tidy real git, advise from the rollups and report Relay\'s health', async () => {
  const { conn, repo, root, worktrees } = project();
  const { call: hostCall } = host();
  const tools = composeTools(opsTools({ conn, repoDir: repo, worktrees, host: hostCall, procedures: { 'git.diff': diff }, now: () => 100 * 86_400_000 }));

  // git: what it holds, a stash dropped by name only, a copy Relay made removed (row, folder and branch), a first commit only where none is.
  writeFileSync(join(repo, 'shared.txt'), 'changed\n');
  sh(repo, 'stash', 'push', '--quiet');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${M1}', '${S1}', 'Build', '{}', 'active', 1, 1)`);
  const copy = await worktrees.createBuild(M1, 'relay/one');
  commit(copy.path, { 'one.txt': 'one\n' }, 'one');
  const git = await call(tools, 'git_status') as { branch: string; hasCommit: boolean; stashes: string[]; copies: { id: string }[] };
  expect([git.branch, git.hasCommit, git.stashes.length, git.copies.map((each) => each.id)]).toEqual(['main', true, 1, [copy.id]]);
  expect(await call(tools, 'git_status', { sliceId: S1 })).toMatchObject({ copy: { id: copy.id, branch: 'relay/one' }, status: [], commits: [expect.stringContaining('one')] });
  // a long status is cut, and says so
  for (let n = 0; n < 201; n += 1) writeFileSync(join(copy.path, `new-${n}.txt`), 'x');
  const long = await call(tools, 'git_status', { sliceId: S1 }) as { status: string[]; statusTruncated: unknown };
  expect([long.status.length, long.statusTruncated]).toEqual([200, { shown: 200, total: 201 }]);
  for (let n = 0; n < 201; n += 1) rmSync(join(copy.path, `new-${n}.txt`));
  // a diff is the owner's own `git.diff`, asked as the window asks it
  const REL = 'rel-1';
  expect(await call(tools, 'git_status', { sliceId: S1, includeDiff: true, path: 'one.txt' })).toEqual({ asked: { target: 'slice', sliceId: S1, path: 'one.txt' } });
  expect(await call(tools, 'git_status', { releaseId: REL })).toEqual({ asked: { target: 'release', releaseId: REL } });
  await expect(call(tools, 'git_status', { sliceId: S1, releaseId: REL })).rejects.toThrow('not both');
  await expect(call(tools, 'git_status', { includeDiff: true })).rejects.toThrow('needs a sliceId');
  expect(diff).toHaveBeenCalledTimes(2);
  await expect(call(tools, 'git_tidy', { action: 'drop_stash', stash: 'HEAD; rm -rf /' })).rejects.toThrow('stash@{0}');
  await call(tools, 'git_tidy', { action: 'drop_stash', stash: 'stash@{0}' });
  await expect(call(tools, 'git_tidy', { action: 'remove_copy', copyId: 'not-a-copy' })).rejects.toThrow('copy Relay made');
  await call(tools, 'git_tidy', { action: 'remove_copy', copyId: copy.id });
  expect([existsSync(copy.path), sh(repo, 'stash', 'list'), sh(repo, 'branch', '--list', 'relay/one')]).toEqual([false, '', '']);
  await expect(call(tools, 'git_tidy', { action: 'commit_first' })).rejects.toThrow('already has a commit');
  const fresh = join(root, 'fresh');
  mkdirSync(fresh);
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: fresh });
  for (const [key, value] of [['user.name', 'Relay Test'], ['user.email', 'test@relay.invalid'], ['commit.gpgsign', 'false']]) sh(fresh, 'config', key as string, value as string);
  writeFileSync(join(fresh, 'a.txt'), 'a\n');
  const freshTools = composeTools(opsTools({ conn, repoDir: fresh, worktrees, host: hostCall, procedures: { 'git.diff': diff } }));
  expect(await call(freshTools, 'git_tidy', { action: 'commit_first', message: 'Start' })).toEqual({ commit: sh(fresh, 'rev-parse', 'HEAD') });

  // Efficiency: the steps ranked with the slowest step in the window (up to and including now), both narrowed by the same filter;
  // suggestions unless asked not to.
  const day = 86_400_000;
  conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, runner_kind, model_id, workflow_slug, workflow_kind, state, outcome, active_ms, created_at, updated_at, ended_at)
    VALUES ('done', '${M1}', 'build', 'agent', 1, 'claude', 'opus', 'docs', 'delivery', 'ended', 'succeeded', 60000, ${99 * day}, ${99 * day}, ${99 * day}),
      ('now', '${M1}', 'build', 'agent', 2, 'claude', 'opus', 'docs', 'delivery', 'ended', 'succeeded', 1000, ${100 * day}, ${100 * day}, ${100 * day})`);
  const bottleneck = { kind: 'bottleneck', workflowSlug: 'docs', stepName: 'build' };
  expect(await call(tools, 'efficiency_report')).toMatchObject({ rows: [{ stepName: 'build', model: 'opus', dispatches: 2 }], suggestions: [bottleneck] });
  expect(await call(tools, 'efficiency_report', { stepName: 'review' })).toMatchObject({ rows: [], suggestions: [] });
  expect(await call(tools, 'efficiency_report', { includeSuggestions: false })).not.toHaveProperty('suggestions');
  expect(await call(tools, 'efficiency_report', { workflowSlug: 'feature' })).toMatchObject({ rows: [], suggestions: [] });
  // The tool is the efficiency.report procedure itself: over the same pinned window, the same report.
  const pinned = { since: 0, until: 101 * day };
  expect(await call(tools, 'efficiency_report', pinned)).toEqual(await projectHandlers(conn, () => 0)['efficiency.report'](pinned));

  // One tool, three procedures: `releaseId` drills into a release, `sliceId` (with `runId`) into a slice's waterfall, anything else is the report.
  conn.db.exec(`INSERT INTO releases (id, milestone_id, idempotency_key, title, target, state, created_at, updated_at) VALUES ('rel-1', '${M1}', 'k1', 'First', 'git-tag', 'pending', 1, 1);
    UPDATE slices SET release_id = 'rel-1' WHERE id = '${S1}'`);
  const handlers = projectHandlers(conn, () => 0);
  expect(await call(tools, 'efficiency_report', { releaseId: 'rel-1', limit: 5 })).toEqual(await handlers['efficiency.releaseSlices']({ releaseId: 'rel-1', limit: 5 }));
  expect(await call(tools, 'efficiency_report', { releaseId: 'rel-1' })).toMatchObject({ releaseId: 'rel-1', slices: [{ sliceId: S1 }] });
  expect(await call(tools, 'efficiency_report', { sliceId: S1, runId: M1, limit: 5 })).toEqual(await handlers['efficiency.sliceWaterfall']({ sliceId: S1 as never, runId: M1 as never, limit: 5 }));
  expect(await call(tools, 'efficiency_report', { sliceId: S1 })).toMatchObject({ sliceId: S1, releaseId: 'rel-1', runId: M1 });
  await expect(call(tools, 'efficiency_report', { releaseId: 'nope' })).rejects.toThrow('No release nope');
  await expect(call(tools, 'efficiency_report', { sliceId: S3.replace('3', 'f') })).rejects.toThrow('No slice');
  await expect(call(tools, 'efficiency_report', { releaseId: 'rel-1', sliceId: S1 })).rejects.toThrow('not both');
  await expect(call(tools, 'efficiency_report', { releaseId: 'rel-1', limit: 101 })).rejects.toThrow('limit');
  await expect(call(tools, 'efficiency_report', { releaseId: 'rel-1', since: 0 })).rejects.toThrow('since');
  await expect(call(tools, 'efficiency_report', { limit: 5 })).rejects.toThrow('limit');

  // Health: a dispatch quiet for an hour, a slice held for the owner, the baseline, the server; dismissed and remembered.
  conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('quiet', '${M1}', 'review', 'review', 'running', ${100 * day - 3_600_000}, 1);
    UPDATE slices SET hold_code = 'owner_requested', hold_message = 'Held for a look', hold_since = 5 WHERE id = '${S2}'`);
  expect(await call(tools, 'relay_health')).toMatchObject({
    stuckDispatches: [{ id: 'quiet' }], baseline: null, heldSlices: [{ id: S2, holdCode: 'owner_requested', holdMessage: 'Held for a look', holdSince: 5 }],
    server: { version: '3.0.0' }, dismissedAt: null,
  });
  await call(tools, 'relay_health', { dismiss: true });
  expect(await call(tools, 'relay_health')).toMatchObject({ dismissedAt: 100 * day });

  // Health reads the owner's Inbox, counted past the first page each source lists, as the engine's own head counts it.
  const counted = async () => ((await call(tools, 'relay_health')) as { inbox: { counts: { high: number; normal: number; low: number }; high: unknown[] } }).inbox;
  const before = await counted();
  conn.db.exec(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 60)
    INSERT INTO slices (id, milestone_id, title, position, slice_kind, workflow_slug, hold_code, hold_message, hold_since, created_at, updated_at)
    SELECT printf('00000000-0000-4000-8000-%012d', 100 + i), '${M1}', 'Held', 100 + i, 'docs', 'docs', 'owner_requested', 'Held', i, 1, 1 FROM n`);
  const after = await counted();
  expect(after.counts).toEqual({ ...before.counts, high: before.counts.high + 60 });
  expect(after.high).toHaveLength(after.counts.high);
  expect(inboxHeadSource(conn, () => 100 * day).load().counts.high).toBe(after.counts.high);
});

test('chat reads a pipeline step\'s session as a chat, and refuses to send to, steer or stop it, never waking it as a chat', async () => {
  const { conn, blobs, repo, recordsDir } = project();
  const queue = new ChatQueue(conn, blobs, () => 5);
  const chats = chatHandlers(new ChatReads(conn, (hash) => blobs.read(hash)), new ChatWrites(conn, queue, () => 5), queue);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats, host: host().call }));
  const [run, dispatch, step] = ['00000000-0000-4000-8000-0000000000c1', '00000000-0000-4000-8000-0000000000d1', '00000000-0000-4000-8000-0000000000e1'];
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${run}', '${S1}', 'One', '{}', 'running', 1, 1);
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, role, attempt, state, created_at, updated_at) VALUES ('${dispatch}', '${run}', 'build', 'agent', 'coder', 1, 'running', 1, 1);
    INSERT INTO sessions (id, agent_name, runner_kind, model_id, dispatch_id, state, created_at, updated_at) VALUES ('${step}', 'Coder', 'claude', 'opus', '${dispatch}', 'running', 1, 1);`);
  const manage = async (act: string, more: Record<string, unknown> = {}) =>
    ((await call(tools, 'chat', { action: act, chatIds: [step], ...more })) as { results: { result: unknown }[] }).results[0]?.result;

  expect(await manage('read')).toHaveProperty('items');
  for (const act of ['send', 'steer', 'stop']) {
    await expect(manage(act, { text: 'Hi' }), act).rejects.toThrow(`${step} is not a chat session: stop its slice or workflow run instead`);
  }
  expect(row(conn, 'SELECT state, ended_at AS ended FROM sessions WHERE id = ?', step)).toEqual({ state: 'running', ended: null });
  expect(row(conn, 'SELECT count(*) AS n FROM turns WHERE session_id = ?', step)).toEqual({ n: 0 });
});

test('relay_health uses watchdog deadlines and reports orphaned processes, stuck turns, unscheduled active slices, leaked worktrees, open runs, and mediaTools', async () => {
  const { conn, root, repo, recordsDir, worktrees } = project();
  const at = 100 * 86_400_000;
  const mediaTools = { ffmpeg: true, ffprobe: false, transcriber: 'whisper' };
  const hostCall: HostCall = async () => ({ version: '3.0.0', uptimeMs: 1, updateAvailable: null, diskFreeBytes: 1, mediaTools });
  const tools = composeTools(opsTools({ conn, repoDir: repo, worktrees, host: hostCall, procedures: { 'git.diff': diff }, now: () => at }));

  conn.db.exec(`
    UPDATE slices SET title = 'Scheduled active', state = 'active', current_step = 'build' WHERE id = '${S1}';
    UPDATE slices SET title = 'Unscheduled active', state = 'active', current_step = 'build' WHERE id = '${S2}';
    INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at, ended_at) VALUES
      ('run-open', '${S1}', 'Build S1', '{}', 'active', 10, 10, NULL),
      ('run-ended', '${S2}', 'Old S2', '{}', 'ended', 1, 5, 5);
    -- Watchdog deadlines: 'patient' has a 120m wall / 30m idle timeout (running 90m, quiet 20m -> healthy);
    -- 'expired' has a 5m idle timeout (quiet 6m -> idle_timeout); 'short-wall' has a 5m wall / 10m idle timeout (running 6m -> wall_timeout).
    INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, config_json, created_at, updated_at, last_heartbeat_at, ended_at) VALUES
      ('patient', 'run-open', 'build', 'agent', 'running', '{"timeoutMs":7200000,"idleTimeoutMs":1800000}', ${at - 90 * 60_000}, ${at - 20 * 60_000}, ${at - 20 * 60_000}, NULL),
      ('expired', 'run-open', 'review', 'review', 'running', '{"timeoutMs":3600000,"idleTimeoutMs":300000}', ${at - 6 * 60_000}, ${at - 6 * 60_000}, ${at - 6 * 60_000}, NULL),
      ('short-wall', 'run-open', 'verify', 'agent', 'running', '{"timeoutMs":300000,"idleTimeoutMs":600000}', ${at - 6 * 60_000}, ${at - 60_000}, ${at - 60_000}, NULL),
      ('done-disp', 'run-ended', 'build', 'agent', 'ended', NULL, 1, 5, 5, 5);
    INSERT INTO sessions (id, agent_name, runner_kind, state, dispatch_id, created_at, updated_at, ended_at) VALUES
      ('sess-live', 'Coder', 'claude', 'open', 'patient', 1, 1, NULL),
      ('sess-ended', 'Coder', 'claude', 'closed', 'done-disp', 1, 5, 5),
      ('sess-orphan-turn', 'Coder', 'claude', 'open', NULL, 1, 1, NULL),
      ('sess-short-wall', 'Coder', 'claude', 'open', 'short-wall', 1, 1, NULL),
      ('sess-done-chat', 'Chat', 'claude', 'open', NULL, 1, 5, 5);
    -- Active processes: current PID on live session is healthy; dead PID and ended-dispatch PID are orphaned.
    INSERT INTO active_processes (pid, kind, dispatch_id, session_id, command, started_at) VALUES
      (${process.pid}, 'runner', 'patient', 'sess-live', 'claude', 1),
      (999999, 'runner', 'patient', 'sess-live', 'claude', 2),
      (${process.ppid}, 'runner', 'done-disp', 'sess-ended', 'claude', 3);
    -- Turns: 90m turn on 120m-timeout 'patient' is healthy; closed session, 25m chat with no active process, and 6m turn on 5m-timeout 'short-wall' are stuck.
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, started_at) VALUES
      ('sess-live', 'patient', 1, 'user', 'running', ${at - 90 * 60_000}, ${at - 90 * 60_000}),
      ('sess-ended', 'done-disp', 1, 'user', 'running', ${at - 10_000}, ${at - 10_000}),
      ('sess-orphan-turn', NULL, 1, 'user', 'running', ${at - 25 * 60_000}, ${at - 25 * 60_000}),
      ('sess-short-wall', 'short-wall', 1, 'user', 'running', ${at - 6 * 60_000}, ${at - 6 * 60_000});
    UPDATE milestones SET branch_name = 'M2/web' WHERE id = '${M2}';
    UPDATE milestones SET branch_name = 'M1/engine', pr_number = 7, pr_state = 'open' WHERE id = '${M1}';
    -- Build worktrees: ended run and missing path are leaked; existing path and in-progress 'creating' worktree are healthy.
    INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES
      ('wt-healthy', 'run-open', 'build', '${repo}', 'relay/ok', 'abc', 'active', 1),
      ('wt-creating', 'run-open', 'build', '${join(repo, 'creating-dir')}', 'relay/creating', 'abc', 'creating', 2),
      ('wt-ended', 'run-ended', 'build', '${recordsDir}', 'relay/old', 'abc', 'active', 3),
      ('wt-missing', 'run-open', 'build', '${join(repo, 'no-such-dir')}', 'relay/gone', 'abc', 'active', 4),
      -- an idle pairing workspace has no run and is not a leak
      ('pair-sess-live', NULL, 'build', '${join(repo, 'pair-dir')}', 'pair/sess-live', 'abc', 'active', 5),
      ('milestone-${M1}', NULL, 'build', '${root}', 'M1/engine', 'abc', 'ready', 6),
      ('milestone-${M2}', NULL, 'build', '${join(repo, 'missing-milestone')}', 'M2/web', 'abc', 'ready', 7);
    INSERT INTO worktree_sessions (session_id, created_at) VALUES ('sess-live', 1);
  `);
  await expect(call(tools, 'git_tidy', { action: 'remove_copy', copyId: 'pair-sess-live' })).rejects.toThrow('pairing workspace');

  const health = await call(tools, 'relay_health') as Record<string, unknown>;
  expect(health).toMatchObject({
    stuckDispatches: [
      { id: 'expired', reason: 'idle_timeout', idleTimeoutMs: 300_000 },
      { id: 'short-wall', reason: 'wall_timeout', timeoutMs: 300_000 },
    ],
    orphanedProcesses: [
      { pid: 999999, reason: 'dead_pid' },
      { pid: process.ppid, reason: 'ended_dispatch' },
    ],
    stuckTurns: [
      { sessionId: 'sess-orphan-turn', reason: 'no_active_process' },
      { sessionId: 'sess-short-wall', reason: 'wall_timeout' },
      { sessionId: 'sess-ended', reason: 'ended_session' },
    ],
    unscheduledActiveSlices: [{ id: S2, title: 'Unscheduled active' }],
    leakedWorktrees: [
      { id: 'wt-ended', reason: 'ended_run' },
      { id: 'wt-missing', reason: 'missing_path' },
      { id: `milestone-${M2}`, reason: 'missing_path' },
    ],
    // 'expired' and 'short-wall' started together: the higher rowid ('short-wall', a step with no runner/model/effort) wins.
    openRuns: [{ id: 'run-open', sliceId: S1, activeDispatches: 3, currentDispatch: { step: 'verify', runner: null, model: null, effort: null, startedAt: at - 6 * 60_000, elapsedMs: 6 * 60_000 } }],
    mediaTools,
  });

  conn.db.exec(`
    UPDATE milestones SET archived_at = 2 WHERE id = '${M1}';
    UPDATE milestones SET branch_name = NULL WHERE id = '${M2}';
    UPDATE step_dispatches SET config_json = json_set(config_json, '$.timeoutMs', NULL) WHERE id = 'patient';
    UPDATE step_dispatches SET runner_kind = 'codex', model_id = 'gpt-x', effort = 'high' WHERE id = 'expired';
    UPDATE step_dispatches SET ended_at = ${at} WHERE id = 'short-wall';
  `);
  const updated = await call(tools, 'relay_health') as { openRuns: { currentDispatch: unknown }[]; stuckTurns: { sessionId: string }[] };
  expect(updated).toMatchObject({ leakedWorktrees: expect.arrayContaining([
    { id: `milestone-${M1}`, reason: 'no_run' }, { id: `milestone-${M2}`, reason: 'no_run' },
  ].map((row) => expect.objectContaining(row))) });
  expect(updated.stuckTurns.map((turn) => turn.sessionId)).not.toContain('sess-live');
  expect(updated.openRuns[0]?.currentDispatch).toEqual({ step: 'review', runner: 'codex', model: 'gpt-x', effort: 'high', startedAt: at - 6 * 60_000, elapsedMs: 6 * 60_000 });
  conn.db.exec(`UPDATE step_dispatches SET ended_at = ${at} WHERE id IN ('patient', 'expired')`);
  expect(((await call(tools, 'relay_health')) as { openRuns: { currentDispatch: unknown }[] }).openRuns[0]?.currentDispatch).toBeNull();

  const sql: string[] = [];
  readActiveDispatches({ prepare: (text: string) => (sql.push(text), conn.prepare(text)) });
  const plan = (conn.db.prepare(`EXPLAIN QUERY PLAN ${sql[0]}`).all() as { detail: string }[]).map((r) => r.detail).join('\n');
  expect(plan).toContain('step_dispatches_active');
  expect(plan).not.toMatch(/TEMP B-TREE|SCAN (runs|r)\b/);

  // A chat marked Done (`ended_at` set, `state = 'open'`) still keeps its warm runner and active turn healthy.
  conn.db.exec(`
    UPDATE active_processes SET dispatch_id = NULL, session_id = 'sess-done-chat' WHERE pid = ${process.pid};
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, started_at) VALUES
      ('sess-done-chat', NULL, 1, 'user', 'running', ${at - 10_000}, ${at - 10_000});
  `);
  const doneChatHealth = await call(tools, 'relay_health') as { orphanedProcesses: { sessionId: string | null }[]; stuckTurns: { sessionId: string }[] };
  expect(doneChatHealth.orphanedProcesses.some((p) => p.sessionId === 'sess-done-chat')).toBe(false);
  expect(doneChatHealth.stuckTurns.some((t) => t.sessionId === 'sess-done-chat')).toBe(false);
});

test('tests_run keeps the exit code, classification, counts and output of its run, as the command step does', async () => {
  const { root, conn, blobs, repo, recordsDir } = project();
  const out = join(root, 'vitest.txt');
  writeFileSync(out, VITEST_FAILED);
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(`cat '${out}'; exit 1`);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, now: () => 7 }));

  await call(tools, 'tests_run');

  const run = row(conn, `SELECT id, outcome, exit_code AS exitCode, classification, counts_known AS countsKnown, passed, failed, output_hash AS hash
    FROM check_runs`) as { id: number; hash: string };
  expect(run).toMatchObject({ outcome: 'failed', exitCode: 1, classification: 'tests_failed', countsKnown: 1, passed: 2, failed: 1 });
  expect(blobs.read(run.hash)).toContain('Tests  1 failed | 2 passed (3)');
  expect(row(conn, 'SELECT check_run_id AS id, outcome FROM baselines')).toEqual({ id: run.id, outcome: 'failed' });

  // A check that could not run is kept as a run, but says nothing about HEAD: its baseline stays the last real run.
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run('missing-tool-xyz .');
  await call(tools, 'tests_run');
  expect(row(conn, "SELECT count(*) AS n FROM check_runs WHERE classification = 'did_not_run'")).toEqual({ n: 1 });
  expect(conn.prepare('SELECT check_run_id AS id, outcome FROM baselines').all()).toEqual([{ id: run.id, outcome: 'failed' }]);
});

test('tests_run reads a check run\'s full log in slices by its id, and says when only the excerpt is kept', async () => {
  const { conn, blobs, repo, recordsDir } = project();
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(`node -e "process.stdout.write('é'.repeat(20000) + 'END')"`);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, now: () => 7 }));
  const ran = await call(tools, 'tests_run') as { results: { checkRunId: number }[] };
  const checkRunId = ran.results[0]!.checkRunId;

  let text = '';
  for (let offset: number | null = 0; offset !== null;) {
    const slice = await call(tools, 'tests_run', { checkRunId, offset }) as { text: string; nextOffset: number | null; complete: boolean };
    expect(slice.complete).toBe(true);
    expect(Buffer.byteLength(slice.text)).toBeLessThanOrEqual(16_004);
    text += slice.text;
    offset = slice.nextOffset;
  }
  expect(text).toBe(`${'é'.repeat(20_000)}END`);

  blobs.keepLog(checkRunId, null);
  expect(await call(tools, 'tests_run', { checkRunId })).toMatchObject({ complete: false, text: expect.stringContaining('éé') });
  await expect(call(tools, 'tests_run', { checkRunId: 999 })).rejects.toThrow('No such check run in this project');
});

/** A lease client that grants `test` leases with a 2-core budget, or denies every request for `deny`; each request and release kept. */
function fakeLeases(deny?: 'disk') {
  const requests: string[] = [];
  const released: string[] = [];
  const leases: LeaseClient = {
    requestLease: (kind) => {
      requests.push(kind);
      if (deny !== undefined) return Promise.resolve({ granted: false, reason: deny });
      return Promise.resolve({ granted: true, leaseId: `lease-${requests.length}`, resourceBudget: { cpuCores: 2, nice: 0, hostLoad1m: 0, hostCpuPercent: 0, pressure: 'normal' } });
    },
    renewLease: () => Promise.resolve('granted'),
    releaseLease: (leaseId) => { released.push(leaseId); },
  };
  return { leases, requests, released };
}

test('tests_run runs each check, on the repository and on a slice copy, under a test lease and its budget, with the project tools of each place', async () => {
  const { root, conn, blobs, repo, recordsDir } = project();
  const copy = join(root, 'copy');
  mkdirSync(copy);
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run-1', '${S3}', 'Three', '{}', 'running', 1, 1);
    INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES ('wt-1', 'run-1', 'build', '${copy}', 'b', 'c', 'ready', 1);
    INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, 'test "$RELAY_CPU_BUDGET" = 2 && test "$PROJECT_TOOL" = ready');`);
  const { leases, requests, released } = fakeLeases();
  const prepared: string[] = [];
  const worktrees = { toolsEnv: (dir: string) => { prepared.push(dir); return Promise.resolve({ PROJECT_TOOL: 'ready' }); } };
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, leases, worktrees, now: () => 7 }));

  expect(await call(tools, 'tests_run')).toMatchObject({ results: [{ where: 'project', passed: true }] });
  expect(await call(tools, 'tests_run', { sliceId: S3 })).toMatchObject({ results: [{ sliceId: S3, where: 'copy', passed: true }] });
  expect(requests).toEqual(['test', 'test']);
  expect(released).toEqual(['lease-1', 'lease-2']);
  expect(prepared).toEqual([repo, copy]);
  expect(conn.prepare('SELECT cpu_budget AS cpuBudget FROM check_runs ORDER BY id').all()).toEqual([{ cpuBudget: 2 }, { cpuBudget: 2 }]);
});

/** A project whose committed tools file asks for the system this computer is not, with leases that place a remote check on a worker and refuse every other. */
function foreignProject() {
  const made = project();
  const foreign = process.platform === 'linux' ? 'darwin' : 'linux';
  made.conn.transaction(() => writeSetup(made.conn, { machine: { command: 'true', path: [], os: [foreign] } }));
  const asked: { remote: unknown; need: unknown }[] = [];
  const leases: LeaseClient = {
    requestLease: (_kind, _runId, _signal, remote, need) => {
      asked.push({ remote, need });
      return Promise.resolve(remote
        ? { granted: true, leaseId: 'lease-w', workerId: 'worker-1', resourceBudget: undefined }
        : { granted: false, reason: 'no_match', detail: { cause: 'none_connected' } }) as ReturnType<LeaseClient['requestLease']>;
    },
    renewLease: () => Promise.resolve('granted'),
    releaseLease: () => undefined,
  };
  const started: unknown[] = [];
  const remoteJobs = {
    repoDir: made.repo, jobsDir: join(made.root, 'jobs'),
    run: ({ start }: { start: unknown }) => { started.push(start); return Promise.reject(new RemoteJobError('worker gone', true)); },
  } as unknown as RemoteJobs;
  const tools = composeTools(pipelineTools({
    conn: made.conn, repoDir: made.repo, blobs: made.blobs, recordsDir: made.recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, leases, remoteJobs, now: () => 7,
  }));
  return { ...made, foreign, asked, started, tools };
}

test('tests_run on a project that needs another system sends a clean tree to a worker that fits', async () => {
  const { foreign, asked, started, tools } = foreignProject();
  await expect(call(tools, 'tests_run')).rejects.toThrow(/worker gone|No computer/);
  expect(asked[0]).toMatchObject({ remote: true, need: { os: [foreign] } });
  expect(started).toMatchObject([{ type: 'job.start', work: { kind: 'check' } }]);
});

test('tests_run on a project that needs another system, with uncommitted changes, says to commit them first and sends nothing', async () => {
  const { repo, asked, started, tools } = foreignProject();
  writeFileSync(join(repo, 'wip.txt'), 'not committed');
  await expect(call(tools, 'tests_run')).rejects.toThrow('Commit these changes first');
  expect(started).toEqual([]);
  expect(asked.every(({ remote }) => !remote)).toBe(true);
});

test('tests_run runs every check in each place, reports each one\'s folder, command and outcome, and keeps a check run per check', async () => {
  const { root, conn, blobs, repo, recordsDir } = project();
  const copy = join(root, 'copy');
  mkdirSync(join(copy, 'ticket fetcher'), { recursive: true });
  mkdirSync(join(repo, 'ticket fetcher'));
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run-1', '${S3}', 'Three', '{}', 'running', 1, 1);
    INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES ('wt-1', 'run-1', 'build', '${copy}', 'b', 'c', 'ready', 1);
    DELETE FROM project_checks;
    INSERT INTO project_checks (position, cwd, command) VALUES (0, '.', 'true'), (1, 'ticket fetcher', 'test "$(basename "$PWD")" = "ticket fetcher"');`);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, now: () => 7 }));

  const report = await call(tools, 'tests_run') as { command: string; passed: boolean; results: { cwd: string; command: string; passed: boolean; classification: string }[] };
  expect(report).toMatchObject({ command: 'true; ticket fetcher: test "$(basename "$PWD")" = "ticket fetcher"', passed: true, checks: [{ cwd: '.' }, { cwd: 'ticket fetcher' }] });
  expect(report.results.map(({ cwd, command, passed, classification }) => ({ cwd, command, passed, classification }))).toEqual([
    { cwd: '.', command: 'true', passed: true, classification: 'passed' },
    { cwd: 'ticket fetcher', command: 'test "$(basename "$PWD")" = "ticket fetcher"', passed: true, classification: 'passed' },
  ]);
  expect(await call(tools, 'tests_run', { sliceId: S3 })).toMatchObject({ passed: true, results: [{ where: 'copy', cwd: '.' }, { where: 'copy', cwd: 'ticket fetcher' }] });
  expect(conn.prepare('SELECT slice_id AS sliceId, cwd FROM check_runs ORDER BY id').all()).toEqual([
    { sliceId: null, cwd: '.' }, { sliceId: null, cwd: 'ticket fetcher' }, { sliceId: S3, cwd: '.' }, { sliceId: S3, cwd: 'ticket fetcher' },
  ]);

  conn.db.exec("UPDATE project_checks SET command = 'false' WHERE position = 0");
  expect(await call(tools, 'tests_run')).toMatchObject({ passed: false, results: [{ cwd: '.', passed: false, classification: 'tests_failed' }] }); // a failing root check stops the folders'
});

test('tests_run with wait false answers a job id at once, read back by jobId until its report, whose outputs share one bound, is kept', async () => {
  const { root, conn, blobs, repo, recordsDir } = project();
  for (const [n, sliceId] of [[1, S1], [2, S2]] as const) {
    mkdirSync(join(root, `copy-${n}`));
    conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run-${n}', '${sliceId}', 'x', '{}', 'running', 1, 1);
      INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES ('wt-${n}', 'run-${n}', 'build', '${join(root, `copy-${n}`)}', 'b${n}', 'c', 'ready', 1);`);
  }
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(`node -e "process.stdout.write('x'.repeat(30000))"`);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, now: () => 7 }));

  const started = await call(tools, 'tests_run', { milestoneId: M1, wait: false }) as { jobId: string; state: string };
  expect(started).toEqual({ jobId: expect.stringMatching(/^[0-9a-f-]{36}$/), state: 'running' });
  const done = await vi.waitFor(async () => {
    const job = await call(tools, 'tests_run', { jobId: started.jobId }) as { state: string; results: { checkRunId: number; output: string }[] };
    expect(job.state).toBe('done');
    return job;
  });
  const ids = (conn.prepare('SELECT id FROM check_runs ORDER BY id').all() as { id: number }[]).map((each) => each.id);
  expect(done.results).toMatchObject(ids.map((checkRunId, i) => ({ sliceId: [S1, S2][i], where: 'copy', passed: true, checkRunId })));
  expect(done.results.map((result) => [result.output.length, result.output.includes(`check run ${result.checkRunId} keeps the whole output`)])).toEqual([[8_000, true], [8_000, true]]);
  await expect(call(tools, 'tests_run', { jobId: 'gone' })).rejects.toThrow('No tests_run job gone');
});

test('tests_run fails without spawning the check when its test lease is denied for disk', async () => {
  const { root, conn, blobs, repo, recordsDir } = project();
  const marker = join(root, 'ran.txt');
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run(`touch '${marker}'`);
  const { leases, requests } = fakeLeases('disk');
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, leases, now: () => 7 }));

  await expect(call(tools, 'tests_run')).rejects.toThrow('Could not acquire test lease (disk)');
  expect(requests).toEqual(['test']);
  expect(existsSync(marker)).toBe(false);
  expect(row(conn, 'SELECT count(*) AS n FROM check_runs')).toEqual({ n: 0 });
});

test('draining TestsJobs aborts a running wait: false tests_run job without recording a check run', async () => {
  const { conn, blobs, repo, recordsDir } = project();
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run('sleep 30');
  const jobs = new TestsJobs();
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, jobs, now: () => 7 }));

  const started = await call(tools, 'tests_run', { wait: false }) as { jobId: string; state: string };
  expect(started.state).toBe('running');
  await jobs.drain();

  expect(await call(tools, 'tests_run', { jobId: started.jobId })).toEqual({
    jobId: started.jobId, state: 'failed', error: 'The check was stopped before it finished',
  });
  expect(row(conn, 'SELECT count(*) AS n FROM check_runs')).toEqual({ n: 0 });
  await expect(call(tools, 'tests_run', { wait: false })).rejects.toThrow('draining');
});

test('draining TestsJobs aborts and awaits a synchronous tests_run, and refuses a new one', async () => {
  const { conn, blobs, repo, recordsDir } = project();
  conn.prepare('INSERT OR REPLACE INTO project_checks (position, command) VALUES (0, ?)').run('sleep 30');
  const jobs = new TestsJobs();
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, recordsDir, pipeline: {} as never, chats: {} as never, host: host().call, jobs, now: () => 7 }));

  const waiting = expect(call(tools, 'tests_run')).rejects.toThrow('The check was stopped before it finished');
  await new Promise((resolve) => setImmediate(resolve)); // let the call reach its handler, which tracks the run
  await jobs.drain();
  await waiting;
  expect(row(conn, 'SELECT count(*) AS n FROM check_runs')).toEqual({ n: 0 });
  await expect(call(tools, 'tests_run')).rejects.toThrow('draining');
});

describe('saved records', () => {
  const dirs: string[] = [];
  afterEach(() => dirs.splice(0).forEach((dir) => rmSync(dir, { recursive: true, force: true })));

  function dataDir() {
    const data = mkdtempSync(join(tmpdir(), 'relay-records-'));
    dirs.push(data);
    const recordsDir = join(data, 'records');
    for (const folder of [join(recordsDir, 'docs'), join(data, 'uploads'), join(data, 'outside')]) mkdirSync(folder, { recursive: true });
    return { data, recordsDir };
  }

  test('uploads resolve under the uploads folder beside records, every other kind under records, and a non-file path nowhere', () => {
    const { data, recordsDir } = dataDir();
    expect(projectUploadsDir(recordsDir)).toBe(join(data, 'uploads'));
    expect(projectFileLocation(recordsDir, 'uploads/a b.png')).toEqual({ root: join(data, 'uploads'), file: join(data, 'uploads', 'a b.png') });
    expect(projectFileLocation(recordsDir, 'docs/x.md')).toEqual({ root: recordsDir, file: join(recordsDir, 'docs', 'x.md') });
    expect(['uploads/../x', 'uploads/x.relay-media', 'notes/x.md'].map((path) => projectFileLocation(recordsDir, path))).toEqual([undefined, undefined, undefined]);
  });

  test('a saved doc or upload passes; a missing file, a folder and a link out of its root are refused', async () => {
    const { data, recordsDir } = dataDir();
    writeFileSync(join(recordsDir, 'docs', 'rules.md'), '# Rules');
    writeFileSync(join(data, 'uploads', 'brief.pdf'), 'pdf');
    writeFileSync(join(data, 'outside', 'secret.md'), 'secret');
    symlinkSync(join(data, 'outside', 'secret.md'), join(recordsDir, 'docs', 'link.md'));
    symlinkSync(join(data, 'outside', 'secret.md'), join(data, 'uploads', 'link.pdf'));
    mkdirSync(join(data, 'uploads', 'dir.d'));

    await expect(Promise.all([assertSavedRecord(recordsDir, 'docs/rules.md'), assertSavedRecord(recordsDir, 'uploads/brief.pdf')])).resolves.toBeDefined();
    for (const path of ['docs/none.md', 'uploads/none.pdf', 'uploads/dir.d', 'docs/link.md', 'uploads/link.pdf']) {
      await expect(assertSavedRecord(recordsDir, path)).rejects.toThrow(`no saved record at ${path}`);
    }
  });

  test('parallel lanes saving the same title keep separate reports, while a single-model save keeps its plain name', async () => {
    const { data, recordsDir } = dataDir();
    const conn = openProjectDatabase(join(data, 'project.db'), () => 42);
    const paths = await Promise.all([0, 1].map((lane) => keepRecord(conn, recordsDir, 'report', 'Review', `lane ${lane}`, lane)));
    const plain = await keepRecord(conn, recordsDir, 'report', 'Review', 'solo');
    expect([paths, plain]).toEqual([['reports/review-lane-1.md', 'reports/review-lane-2.md'], 'reports/review.md']);
    expect(paths.map((path) => readFileSync(join(recordsDir, path), 'utf8'))).toEqual(['lane 0', 'lane 1']);
  });
});

describe('tests jobs', () => {
  test('clipOutput keeps output within its room, reports exact cut characters, and stays within room when room is tiny', () => {
    expect(clipOutput('short', 100, 1)).toBe('short');
    const raw = `FIRST ERROR${'.'.repeat(5_000)}Tests 1 failed`;
    const clipped = clipOutput(raw, 300, 42);
    expect(clipped.length).toBe(300);
    expect(clipped.startsWith('FIRST ERROR')).toBe(true);
    expect(clipped.endsWith('Tests 1 failed')).toBe(true);
    const note = /\n…\[(\d+) characters cut: check run 42 keeps the whole output\]…\n/.exec(clipped);
    expect(note).not.toBeNull();
    expect(Number(note?.[1])).toBe(raw.length - (clipped.length - (note?.[0].length ?? 0)));

    // Tiny room (smaller than or equal to the note) still never exceeds room.
    expect(clipOutput('x'.repeat(200), 20, 7)).toBe('x'.repeat(20));
    expect(clipOutput('x'.repeat(200), 0, 7)).toBe('');
  });

  test('TestsJobs.drain aborts running jobs, waits for them to settle, and refuses new jobs', async () => {
    const jobs = new TestsJobs();
    let settled = false;
    let sawAbort = false;
    const started = jobs.start((signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => {
        sawAbort = true;
        queueMicrotask(() => {
          settled = true;
          reject(new Error('aborted'));
        });
      }, { once: true });
    }));
    expect(jobs.read(started.jobId)).toEqual({ jobId: started.jobId, state: 'running' });

    await jobs.drain();
    expect([sawAbort, settled]).toEqual([true, true]);
    expect(jobs.read(started.jobId)).toEqual({ jobId: started.jobId, state: 'failed', error: 'aborted' });
    expect(() => jobs.start(() => Promise.resolve({ command: 'true', checks: [], passed: true, results: [] }))).toThrow('draining');
  });

  test('TestsJobs.track answers like the run, but drain aborts and awaits it and refuses new ones', async () => {
    const jobs = new TestsJobs();
    const report = { command: 'true', checks: [], passed: true, results: [] };
    await expect(jobs.track(() => Promise.resolve(report))).resolves.toBe(report);

    let settled = false;
    const tracked = jobs.track((signal) => new Promise((_resolve, reject) => {
      signal.addEventListener('abort', () => queueMicrotask(() => { settled = true; reject(new Error('aborted')); }), { once: true });
    }));
    const rejected = expect(tracked).rejects.toThrow('aborted');
    await jobs.drain();
    expect(settled).toBe(true);
    await rejected;
    await expect(jobs.track(() => Promise.resolve(report))).rejects.toThrow('draining');
  });
});
