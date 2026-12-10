// Lead's project-local tools (pipeline, ops and coordination) against a real `project.db`, a real git repository, a
// real knowledge folder and real ACP sessions over an in-memory runner; only the host across the IPC hop is answered here.
import { DEFAULT_VERSION, EMPTY_CAPABILITIES, type StepSlotConfig, type Subscription, type WorkflowStep } from '@relay-v3/contract';
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test, vi } from 'vitest';
import { mockRunner, toolTokenOf } from '../acp/fixture';
import { commit, sh, tempRepo, testWorktrees } from '../git/fixture';
import { MergeQueue, ToolServer } from '../index';
import { loadPacks } from '../knowledge/packs';
import { PipelineCoordinator } from '../pipeline/coordinator';
import { scriptedAdapters } from '../pipeline/fixture';
import { VITEST_FAILED } from '../pipeline/run-command.fixture';
import { chatHandlers } from '../views/chat-handlers';
import { projectHandlers } from '../views/project-handlers';
import { ChatQueue } from '../views/chat-queue';
import { ChatReads } from '../views/chat-reads';
import { ChatWrites } from '../views/chat-writes';
import type { LeaseClient, Snapshots } from '../views/session';
import { coordTools } from './coord-tools';
import { composeTools } from './actions';
import { opsTools } from './ops-tools';
import { pipelineTools, type HostCall } from './pipeline-tools';
import type { ToolCaller, ToolHandler } from './server';
import { TestsJobs } from './tests-jobs';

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
    UPDATE project_settings SET check_command = 'test -f shared.txt' WHERE id = 1;`);
  const blobs = new BlobStore(join(root, 'blobs'));
  return { root, repo, conn, blobs, knowledgeDir: join(root, 'knowledge'), worktrees: testWorktrees(conn, root, repo) };
}

/** The host across the IPC hop: its app rules and server status, each call kept. */
function host(): { call: HostCall; calls: unknown[] } {
  let rules = '';
  const calls: unknown[] = [];
  const call: HostCall = (request) => {
    calls.push(request);
    if (request.name === 'host.appRules') return Promise.resolve({ content: request.input.op === 'set' ? (rules = request.input.content) : rules });
    return Promise.resolve({ version: '3.0.0', uptimeMs: 5, updateAvailable: null, diskFreeBytes: 1 });
  };
  return { call, calls };
}

const call = (tools: Record<string, ToolHandler>, name: string, args: Record<string, unknown> = {}, caller: ToolCaller = lead): Promise<unknown> =>
  Promise.resolve().then(() => tools[name]?.(args, caller));
const row = (conn: ReturnType<typeof openProjectDatabase>, sql: string, ...params: string[]): unknown => conn.prepare(sql).get(...params);

test('the pipeline tools work the real pipeline, roadmap, settings, chats and check through their own procedures', async () => {
  const { conn, blobs, repo, knowledgeDir, worktrees } = project();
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
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, knowledgeDir, pipeline: pipeline.handlers, chats, host: hostCall, now: () => 7 }));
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

  // House rules: the project's in project.db, a note added below them; the app's through the host.
  await call(tools, 'project', { action: 'house_rules', scope: 'project', content: '- Keep it small' });
  expect(await call(tools, 'project', { action: 'house_rules', scope: 'project', note: 'No new tables' })).toEqual({ scope: 'project', content: '- Keep it small\n- No new tables\n' });
  expect(await call(tools, 'project', { action: 'house_rules', scope: 'app', note: 'Be kind' })).toEqual({ scope: 'app', content: '- Be kind\n' });
  expect(calls.map((each) => (each as { input: { op: string } }).input.op)).toEqual(['get', 'set']);

  // The release recipe, and the set-up items derived from it, the check, the rules and the knowledge folder.
  expect(await call(tools, 'recipe', { action: 'release', how: 'command', command: 'npm publish' })).toEqual({ recipe: { kind: 'command', command: 'npm publish' }, source: 'saved', problem: null });
  expect(await call(tools, 'recipe', { action: 'release', how: 'found' })).toEqual({ recipe: { kind: 'command', command: 'npm publish' }, source: 'saved', problem: null });
  await call(tools, 'project', { action: 'setup', setup: 'not_now', setupItemId: 'knowledge' });
  await call(tools, 'project', { action: 'setup', setup: 'note', setupItemId: 'knowledge', value: 'After M2' });
  const setup = await call(tools, 'project', { action: 'setup', setup: 'fix', setupItemId: 'check', value: 'true' }) as { items: unknown[] };
  expect(setup.items).toEqual([
    { id: 'check', title: 'The project check', done: true, state: null, note: null, detected: null },
    { id: 'release', title: 'How the project is released', done: true, state: null, note: null, source: 'saved', problem: null },
    { id: 'rules', title: 'House rules', done: true, state: null, note: null },
    { id: 'knowledge', title: 'Knowledge topics', done: false, state: 'not_now', note: 'After M2' },
  ]);
  await call(tools, 'project', { action: 'setup', setup: 'forget', setupItemId: 'knowledge' });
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

test('the ops tools keep valid v3 topics, read and tidy real git, advise from the rollups and report Relay\'s health', async () => {
  const { conn, repo, root, knowledgeDir, worktrees } = project();
  const { call: hostCall } = host();
  const tools = composeTools(opsTools({ conn, knowledge: { dir: knowledgeDir, repoDir: repo }, worktrees, host: hostCall, snapshots: () => NO_SNAPSHOTS, now: () => 100 * 86_400_000 }));

  // A topic for paths, one for no one in particular (given to Lead), a file written, and a pack.md that would not read refused
  // and put back as it was; a bad file name or a pack.md given both whole and by its fields is refused before anything is written.
  expect(await call(tools, 'knowledge', { action: 'save_pack', title: 'Storage Rules', covers: ['*.sql', 'packages/storage/**'], description: 'Tables.', reviewers: ['Ann'] }))
    .toEqual({ topic: 'storage-rules', created: true, notKept: ['reviewers'] });
  await call(tools, 'knowledge', { action: 'save_pack', pack: 'reference', title: 'Reference', description: 'On demand.' });
  expect(await call(tools, 'knowledge', { action: 'save_pack', pack: 'reference', file: 'tables.md', content: '# Tables\n' })).toEqual({ topic: 'reference', file: 'tables.md' });
  const referenceHead = readFileSync(join(knowledgeDir, 'reference', 'pack.md'), 'utf8');
  await expect(call(tools, 'knowledge', { action: 'save_pack', pack: 'reference', file: 'pack.md', content: 'no head' })).rejects.toThrow('no frontmatter');
  await expect(call(tools, 'knowledge', { action: 'save_pack', pack: 'reference', title: 'Renamed', file: 'pack.md', content: referenceHead })).rejects.toThrow('not both');
  expect(readFileSync(join(knowledgeDir, 'reference', 'pack.md'), 'utf8')).toBe(referenceHead);
  await expect(call(tools, 'knowledge', { action: 'save_pack', title: 'Loose', file: 'notes.txt', content: 'x' })).rejects.toThrow('Markdown (.md)');
  expect(existsSync(join(knowledgeDir, 'loose'))).toBe(false);
  await expect(call(tools, 'knowledge', { action: 'save_pack', pack: '../escape', file: 'x.md', content: 'x' })).rejects.toThrow('plain name');
  await expect(call(tools, 'knowledge', { action: 'save_pack', pack: 'storage-rules', covers: ['*.sql\nroles: x'] })).rejects.toThrow('one non-empty line');
  expect(loadPacks(knowledgeDir)).toMatchObject({
    invalid: [],
    packs: [
      { name: 'reference', title: 'Reference', roles: ['lead'], paths: [], everyone: false, text: 'On demand.\n\n# Tables' },
      { name: 'storage-rules', title: 'Storage Rules', paths: ['*.sql', 'packages/storage/**'], roles: [] },
    ],
  });
  const status = await call(tools, 'knowledge_read', { action: 'status', check: true, deep: true }) as { topics: unknown[]; invalid: unknown[] };
  expect(status.topics).toEqual([
    { topic: 'reference', title: 'Reference', paths: [], roles: ['lead'], everyone: false, standing: 'unverified', changed: [], files: ['pack.md', 'tables.md'] },
    { topic: 'storage-rules', title: 'Storage Rules', paths: ['*.sql', 'packages/storage/**'], roles: [], everyone: false, standing: 'unverified', changed: [], files: ['pack.md'] },
  ]);
  await expect(call(tools, 'knowledge_read', { action: 'status', refresh: 'all' })).rejects.toThrow('No model is set for knowledge refresh');

  // git: what it holds, a stash dropped by name only, a copy Relay made removed (row, folder and branch), a first commit only where none is.
  writeFileSync(join(repo, 'shared.txt'), 'changed\n');
  sh(repo, 'stash', 'push', '--quiet');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${M1}', '${S1}', 'Build', '{}', 'active', 1, 1)`);
  const copy = await worktrees.createBuild(M1, 'relay/one');
  commit(copy.path, { 'one.txt': 'one\n' }, 'one');
  const git = await call(tools, 'git_status') as { branch: string; hasCommit: boolean; stashes: string[]; copies: { id: string }[] };
  expect([git.branch, git.hasCommit, git.stashes.length, git.copies.map((each) => each.id)]).toEqual(['main', true, 1, [copy.id]]);
  expect(await call(tools, 'git_status', { sliceId: S1 })).toMatchObject({ copy: { id: copy.id, branch: 'relay/one' }, status: [], commits: [expect.stringContaining('one')] });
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
  const freshTools = composeTools(opsTools({ conn, knowledge: { dir: knowledgeDir, repoDir: fresh }, worktrees, host: hostCall, snapshots: () => NO_SNAPSHOTS }));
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
    stuckDispatches: [{ id: 'quiet' }], unreadableTopics: [], baseline: null, heldSlices: [{ id: S2, holdCode: 'owner_requested', holdMessage: 'Held for a look', holdSince: 5 }],
    server: { version: '3.0.0' }, dismissedAt: null,
  });
  await call(tools, 'relay_health', { dismiss: true });
  expect(await call(tools, 'relay_health')).toMatchObject({ dismissedAt: 100 * day });
  expect(readFileSync(join(knowledgeDir, 'reference', 'pack.md'), 'utf8')).toMatch(/^---\ntitle: Reference\nroles:\n {2}- 'lead'\n---\n/);
});

/**
 * An ACP runner in memory that offers steering: it opens a session, and each prompt answers `reply` (or never answers,
 * when `hang`); it keeps where each ran and what it was steered with, and `prompting` settles once it is prompted.
 */
function runner(reply: string, hang = false) {
  const prompted: string[] = [];
  const steered: string[] = [];
  const cwds: string[] = [];
  let wasPrompted: () => void = () => undefined;
  const prompting = new Promise<void>((resolve) => (wasPrompted = resolve));
  const textOf = (params: unknown): string => ((params as { prompt: { text: string }[] }).prompt[0] as { text: string }).text;
  const spawn = (_program: string, _args: readonly string[], cwd: string) => {
    cwds.push(cwd);
    const live = mockRunner(7, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: {}, _meta: { steering: { supported: true } } };
        if (method === '_session/steering') return (steered.push(textOf(params)), { outcome: 'injected' });
        if (method === 'session/new') return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        if (method !== 'session/prompt') return {};
        prompted.push(textOf(params));
        wasPrompted();
        if (hang) return new Promise(() => {});
        live.peer.notify('session/update', { sessionId: 'thread-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text: reply } } });
        await new Promise((resolve) => setImmediate(resolve));
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  return { spawn, prompted, steered, cwds, prompting };
}

const CODER = { name: 'Coder', role: 'build', instructions: 'You write code.', tools: [], custom: false };
/** No workflows or subscriptions: a worker runs on Lead's own route. */
const LEADS_ROUTE: Snapshots = { workflows: null, config: null, quota: null, agents: [CODER] };

/** Lead's coordination tools over `spawn`, served (to the runners they start too) by `server`, drained after the test. */
function coordinator(places: Pick<ReturnType<typeof project>, 'conn' | 'blobs' | 'repo' | 'worktrees'>, spawn: ReturnType<typeof runner>['spawn'], onMail: (sessionId: string) => void, snapshots = LEADS_ROUTE) {
  const tools = coordTools({
    conn: places.conn, blobs: places.blobs, repoDir: places.repo, worktrees: places.worktrees, spawn,
    tools: { get server(): ToolServer { return server; }, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => snapshots, onMail, now: () => 50,
  });
  const server = new ToolServer(tools.handlers);
  cleanups.push(() => tools.drain());
  return { ...tools, handlers: composeTools(tools.handlers), server };
}

test('the coordination tools keep runs, tasks, workers and mail in project.db, bound the inbox and abort workers on drain', async () => {
  const { conn, blobs, repo, worktrees } = project();
  const mailed: string[] = [];
  let arrived: () => void = () => undefined;
  const coordinate = (spawn: ReturnType<typeof runner>['spawn']) => coordinator({ conn, blobs, repo, worktrees }, spawn, (sessionId) => (mailed.push(sessionId), arrived()));
  const mail = () => new Promise<void>((resolve) => (arrived = resolve));
  const done = runner('Built it.');
  const { handlers: tools } = coordinate(done.spawn);

  const { runId } = await call(tools, 'workers', { action: 'create_run', objective: 'Ship the parser' }) as { runId: string };
  const { taskId: parse } = await call(tools, 'workers', { action: 'create_task', runId, title: 'Parse', spec: 'Write the parser' }) as { taskId: string };
  const { taskId: review } = await call(tools, 'workers', { action: 'create_task', runId, title: 'Review', spec: 'Review it', role: 'review', dependsOn: [parse] }) as { taskId: string };
  await expect(call(tools, 'workers', { action: 'create_task', runId, title: 'Bad', spec: 'x', dependsOn: [`${runId}/t9`] })).rejects.toThrow('No task');
  await expect(call(tools, 'workers', { action: 'start', taskId: review, agent: 'Coder' })).rejects.toThrow(`waits for ${parse}`);

  // A worker runs the task in its own session and dispatch, on Lead's route, and reports back by mail.
  const reported = mail();
  const { dispatchId, sessionId: worker } = await call(tools, 'workers', { action: 'start', taskId: parse, agent: 'Coder', worktree: 'current' }) as { dispatchId: string; sessionId: string };
  await reported;
  expect(done.prompted).toEqual(['You write code.\n\n# Parse\n\nWrite the parser']);
  expect(row(conn, 'SELECT run_id AS runId, step_name AS step, runner_kind AS runner, model_id AS model, outcome FROM step_dispatches WHERE id = ?', dispatchId))
    .toEqual({ runId, step: parse, runner: 'claude', model: 'opus', outcome: 'succeeded' });
  expect(row(conn, 'SELECT agent_name AS agent, parent_session_id AS parent, dispatch_id AS dispatch, state FROM sessions WHERE id = ?', worker))
    .toEqual({ agent: 'Coder', parent: LEAD, dispatch: dispatchId, state: 'closed' });
  expect(await call(tools, 'worker_read', { dispatchId, limit: 5 })).toMatchObject({ state: 'succeeded', items: [{ kind: 'assistant_message', text: 'Built it.' }] });
  // Another chat reads it (read-only, any dispatch of the project) but cannot stop it: that stays with its coordinator.
  expect(await call(tools, 'worker_read', { dispatchId }, { ...lead, sessionId: worker })).toMatchObject({ kind: 'worker', state: 'succeeded' });
  await expect(call(tools, 'workers', { action: 'stop', dispatchId }, { ...lead, sessionId: worker })).rejects.toThrow('of yours');

  // Mail: the report unread once, then read; a message to the worker, its answer to its coordinator, and a reply.
  const inbox = await call(tools, 'inbox') as { messages: { id: number; kind: string; body: string }[] };
  expect(inbox.messages).toMatchObject([{ kind: 'report', body: expect.stringContaining(`Task ${parse} "Parse" completed`) }]);
  expect(inbox.messages[0]?.body).toContain('Built it.');
  expect(await call(tools, 'inbox')).toEqual({ messages: [], more: null });
  expect(await call(tools, 'inbox', { includeRead: true, limit: 1 })).toMatchObject({ messages: [{ kind: 'report', readAt: 50 }] });
  await call(tools, 'mail', { action: 'send', to: dispatchId, subject: 'Next', body: 'Add tests' });
  const asWorker: ToolCaller = { role: 'worker', sessionId: worker, dispatchId: dispatchId as ToolCaller['dispatchId'] };
  const { messageId } = await call(tools, 'mail', { action: 'send', to: 'coordinator', subject: 'Question', body: 'Which runner?' }, asWorker) as { messageId: number };
  await call(tools, 'mail', { action: 'reply', messageId: String(messageId), body: 'Vitest' });
  expect(await call(tools, 'inbox', {}, asWorker)).toMatchObject({ messages: [{ kind: 'message', body: 'Next\n\nAdd tests' }, { kind: 'reply', body: 'Vitest' }] });
  expect(mailed).toEqual([LEAD, worker, LEAD, worker]);

  // Read mail pages newest first, `before` the last id of the page read last; a limit past 200 is clamped, not refused.
  const newest = await call(tools, 'inbox', { includeRead: true, limit: 1 }, asWorker) as { messages: { id: number }[] };
  expect(newest).toMatchObject({ messages: [{ body: 'Vitest' }], more: { before: newest.messages[0]?.id } });
  expect(await call(tools, 'inbox', { includeRead: true, before: newest.messages[0]?.id }, asWorker)).toMatchObject({ messages: [{ body: 'Next\n\nAdd tests' }], more: null });
  conn.prepare(`WITH RECURSIVE n(i) AS (SELECT 1 UNION ALL SELECT i + 1 FROM n WHERE i < 201)
    INSERT INTO agent_mail (recipient_session_id, kind, body, created_at) SELECT ?, 'message', 'note ' || i, 60 FROM n`).run(worker);
  const capped = await call(tools, 'inbox', { limit: 10_000, markRead: false }, asWorker) as { messages: unknown[]; more: unknown };
  expect([capped.messages.length, capped.more]).toEqual([200, { repeat: true }]);

  // A worker that never ends is stopped; one still running when the engine drains is aborted, and both are recorded; the
  // run and its tasks live in project.db, so a new instance takes them up.
  const { handlers: restarted } = coordinate(runner('', true).spawn);
  const stopped = await call(restarted, 'workers', { action: 'start', taskId: review, agent: 'Coder', worktree: 'current' }) as { dispatchId: string };
  await expect(call(restarted, 'workers', { action: 'finish_run', runId, outcome: 'completed' })).rejects.toThrow('still has workers running');
  expect(await call(restarted, 'workers', { action: 'stop', dispatchId: stopped.dispatchId })).toEqual({ stopped: stopped.dispatchId, wasRunning: true });
  expect(row(conn, 'SELECT outcome FROM step_dispatches WHERE id = ?', stopped.dispatchId)).toEqual({ outcome: 'stopped' });
  const hanging = coordinate(runner('', true).spawn);
  const again = await call(hanging.handlers, 'workers', { action: 'start', taskId: review, agent: 'Coder', worktree: 'current' }) as { dispatchId: string; sessionId: string };
  await hanging.drain();
  expect(row(conn, 'SELECT outcome FROM step_dispatches WHERE id = ?', again.dispatchId)).toEqual({ outcome: 'stopped' });
  expect(row(conn, 'SELECT state FROM sessions WHERE id = ?', again.sessionId)).toEqual({ state: 'closed' });
  await expect(call(hanging.handlers, 'workers', { action: 'start', taskId: review, agent: 'Coder', worktree: 'current' })).rejects.toThrow('draining');

  // The run finishes once no worker of it runs, and then takes no new task.
  expect(await call(tools, 'workers', { action: 'finish_run', runId, outcome: 'completed', summary: 'Parser shipped' })).toEqual({ runId, outcome: 'completed' });
  expect(row(conn, "SELECT state, ended_at AS endedAt, json_extract(pipeline_json, '$.summary') AS summary FROM runs WHERE id = ?", runId))
    .toEqual({ state: 'completed', endedAt: 50, summary: 'Parser shipped' });
  await expect(call(tools, 'workers', { action: 'create_task', runId, title: 'Late', spec: 'x' })).rejects.toThrow('has finished');
});

test('workers started together share the run\'s one copy, a new copy stays a worker\'s own, and only a finished worker session is taken up again', async () => {
  const places = project();
  const { conn } = places;
  let reports = 0;
  let arrived: () => void = () => undefined;
  const reported = (count: number) => new Promise<void>((resolve) => (arrived = () => void (reports >= count && resolve()), arrived()));
  const done = runner('Done.');
  const { handlers: tools } = coordinator(places, done.spawn, () => (reports += 1, arrived()));
  const { runId } = await call(tools, 'workers', { action: 'create_run', objective: 'Copies' }) as { runId: string };
  const tasks: string[] = [];
  for (const title of ['Own', 'First', 'Second', 'Followed', 'Busy']) tasks.push((await call(tools, 'workers', { action: 'create_task', runId, title, spec: title }) as { taskId: string }).taskId);

  // A worker on a new copy first; then two on the run's copy at once, which make it once and never join the private one.
  const alone = await call(tools, 'workers', { action: 'start', taskId: tasks[0], agent: 'Coder', worktree: 'new' }) as { sessionId: string };
  await reported(1);
  await Promise.all([call(tools, 'workers', { action: 'start', taskId: tasks[1], agent: 'Coder' }), call(tools, 'workers', { action: 'start', taskId: tasks[2], agent: 'Coder', worktree: 'run' })]);
  await reported(3);
  const copies = conn.prepare("SELECT path, branch FROM worktrees WHERE run_id = ? AND removed_at IS NULL").all(runId) as { path: string; branch: string }[];
  const shared = copies.find((copy) => copy.branch === `relay/run-${runId.slice(0, 8)}`);
  expect(copies).toHaveLength(2);
  expect(done.cwds).toEqual([copies.find((copy) => copy !== shared)?.path, shared?.path, shared?.path]);
  expect(conn.prepare('SELECT outcome FROM step_dispatches WHERE run_id = ?').all(runId)).toEqual(Array(3).fill({ outcome: 'succeeded' }));

  // The finished worker session is taken up again, open once more; while it works it is never taken up a second time.
  const { handlers: hanging } = coordinator(places, runner('', true).spawn, () => undefined);
  const again = await call(hanging, 'workers', { action: 'start', taskId: tasks[3], agent: 'Coder', worktree: 'current', sessionId: alone.sessionId }) as { dispatchId: string };
  expect(row(conn, 'SELECT dispatch_id AS dispatch, state, ended_at AS endedAt FROM sessions WHERE id = ?', alone.sessionId)).toEqual({ dispatch: again.dispatchId, state: 'open', endedAt: null });
  await expect(call(hanging, 'workers', { action: 'start', taskId: tasks[4], agent: 'Coder', worktree: 'current', sessionId: alone.sessionId })).rejects.toThrow('still working');
  expect(row(conn, 'SELECT dispatch_id AS dispatch FROM sessions WHERE id = ?', alone.sessionId)).toEqual({ dispatch: again.dispatchId });
});

/** A signed-in subscription to runner `id`, started as `command`. */
const subscription = (id: string, command: string): Subscription => ({
  id, label: id, providerKey: id, launch: { command, args: [], env: {} }, status: 'ready', lastError: null, lastProbedAt: null,
  auth: { signedIn: true, account: null, signInCommand: null, authMethods: [] }, capabilities: EMPTY_CAPABILITIES, options: [], models: [], version: DEFAULT_VERSION, quotaWindows: [],
});
const [SONNET, OPUS, GPT] = [{ runner: 'claude', model: 'sonnet' }, { runner: 'claude', model: 'opus' }, { runner: 'codex', model: 'gpt-5' }] as const;
const step = (step_name: string, step_type: WorkflowStep['step_type'], role: string, models: readonly StepSlotConfig[]): WorkflowStep =>
  ({ step_name, step_type, role, adapter: null, enabled: true, models, max_retries: 1, timeout_ms: 60_000, idle_timeout_ms: null });
/** A team workflow whose build runs on Claude and whose review may run on either family, and a Reviewer. */
const TEAM: Snapshots = {
  workflows: {
    workflows: [{ id: 'w', builtIn: false, slug: 'team', title: 'Team', kind: 'delivery', usesWorktree: true, onFailure: 'repair_only',
      steps: [step('build', 'agent', 'build', [SONNET]), step('review', 'review', 'reviewer', [OPUS, GPT])] }],
    catalog: [SONNET, OPUS, GPT].map((slot) => ({ ...slot, available: true })),
  },
  quota: { subscriptions: [subscription('claude', 'claude-code-acp'), subscription('codex', 'codex-acp')] },
  agents: [CODER, { name: 'Reviewer', role: 'reviewer', instructions: 'You review.', tools: [], custom: false }],
  config: null,
};

test('a worker is routed as its role\'s step, a review away from the build\'s family in the repository, and is busy until its runner has gone', async () => {
  const places = project();
  const { conn, repo } = places;
  const started: { program: string; cwd: string }[] = [];
  const reviewSaw: unknown[] = [];
  const verdict = `Looks right. ${'Line by line. '.repeat(300)}`; // a 4 KB report: kept in a blob
  let release: () => void = () => undefined;
  const held = new Promise<void>((resolve) => (release = resolve));
  let reports = 0;
  let arrived: () => void = () => undefined;
  const reported = (count: number) => new Promise<void>((resolve) => (arrived = () => void (reports >= count && resolve()), arrived()));
  // Claude builds and ends; Codex reviews: it tries an edit, asks, reports, and its runner is then held until released.
  const spawn = (program: string, _args: readonly string[], cwd: string) => {
    started.push({ program, cwd });
    let token = '';
    const live = mockRunner(9, {
      notification: () => undefined,
      request: async (method, params) => {
        if (method === 'initialize') return { agentCapabilities: {} };
        if (method === 'session/new') {
          const { env } = (params as { mcpServers: { env: { name: string; value: string }[] }[] }).mcpServers[0] ?? { env: [] };
          token = toolTokenOf(env);
          return { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] };
        }
        if (method !== 'session/prompt' || program !== 'codex-acp') return method === 'session/prompt' ? { stopReason: 'end_turn' } : {};
        reviewSaw.push(await live.peer.request('session/request_permission', {
          sessionId: 'thread-1', toolCall: { toolCallId: 'e1', kind: 'edit', title: 'Edit a.ts' }, options: [{ optionId: 'yes', kind: 'allow_once' }, { optionId: 'no', kind: 'reject_once' }],
        }));
        reviewSaw.push(await server.call(token, 'ask', { question: 'Which file?' }));
        reviewSaw.push(await server.call(token, 'report_done', { outcome: 'succeeded', summary: verdict }));
        await held;
        return { stopReason: 'end_turn' };
      },
    });
    return live.child;
  };
  const { handlers: tools, server } = coordinator(places, spawn, () => (reports += 1, arrived()), TEAM);
  const { runId } = await call(tools, 'workers', { action: 'create_run', objective: 'Routed' }) as { runId: string };
  const { taskId: build } = await call(tools, 'workers', { action: 'create_task', runId, title: 'Build', spec: 'Build it' }) as { taskId: string };
  const { taskId: review } = await call(tools, 'workers', { action: 'create_task', runId, title: 'Review', spec: 'Review it', role: 'review', dependsOn: [build] }) as { taskId: string };
  const { taskId: next } = await call(tools, 'workers', { action: 'create_task', runId, title: 'Next', spec: 'Then this' }) as { taskId: string };

  // Neither start names where to work: a builder takes the run's copy, a reviewer the repository as it is.
  await call(tools, 'workers', { action: 'start', taskId: build, agent: 'Coder' });
  await reported(1);
  const { dispatchId, sessionId } = await call(tools, 'workers', { action: 'start', taskId: review, agent: 'Reviewer' }) as { dispatchId: string; sessionId: string };
  await reported(3); // its question, then its report
  await new Promise((resolve) => setImmediate(resolve)); // the runner takes its report's answer
  const routes = conn.prepare('SELECT step_name AS task, step_type AS type, runner_kind AS runner, model_id AS model FROM step_dispatches WHERE run_id = ? ORDER BY created_at, rowid').all(runId);
  expect(routes).toEqual([{ task: build, type: 'agent', ...SONNET }, { task: review, type: 'review', ...GPT }]);
  expect(started.map(({ program, cwd }) => [program, cwd === repo])).toEqual([['claude-code-acp', false], ['codex-acp', true]]);
  expect(reviewSaw).toMatchObject([{ outcome: { optionId: 'yes' } }, { ok: true }, { ok: true }]);
  expect(row(conn, 'SELECT outcome, summary FROM step_dispatches WHERE id = ?', dispatchId)).toEqual({ outcome: 'succeeded', summary: verdict });
  const { messages } = await call(tools, 'inbox') as { messages: { kind: string; body: string }[] };
  expect(messages.map(({ kind }) => kind)).toEqual(['report', 'question', 'report']);
  expect(messages[2]?.body).toContain(verdict);
  expect(row(conn, "SELECT max(length(body)) < 1024 AS short, count(body_hash) AS blobs FROM agent_mail WHERE kind = 'report' AND sender_session_id = ?", sessionId)).toEqual({ short: 1, blobs: 1 });

  // Reported, but its runner is still up: no follow-up shares its session, and the run cannot finish under it.
  await expect(call(tools, 'workers', { action: 'start', taskId: next, agent: 'Reviewer', sessionId })).rejects.toThrow('still working');
  await expect(call(tools, 'workers', { action: 'finish_run', runId, outcome: 'completed' })).rejects.toThrow('still has workers running');
  release();
});

test('chat reads, steers mid-turn and stops a worker by its session, from its start, and never wakes a worker\'s session as a chat', async () => {
  const places = project();
  const { conn, blobs, repo, knowledgeDir } = places;
  const hang = runner('', true);
  const workers = coordinator(places, hang.spawn, () => undefined);
  const queue = new ChatQueue(conn, blobs, () => 5);
  const chats = chatHandlers(new ChatReads(conn, (hash) => blobs.read(hash)), new ChatWrites(conn, queue, () => 5), queue);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, knowledgeDir, pipeline: {} as never, chats, workers, host: host().call }));
  const { runId } = await call(workers.handlers, 'workers', { action: 'create_run', objective: 'Steer' }) as { runId: string };
  const [first, second] = [await call(workers.handlers, 'workers', { action: 'create_task', runId, title: 'One', spec: 'One' }), await call(workers.handlers, 'workers', { action: 'create_task', runId, title: 'Two', spec: 'Two' })] as { taskId: string }[];
  const manage = async (act: string, session: string, more: Record<string, unknown> = {}) =>
    ((await call(tools, 'chat', { action: act, chatIds: [session], ...more })) as { results: { result: unknown }[] }).results[0]?.result;
  const session = (id: string) => row(conn, 'SELECT s.state, d.outcome FROM sessions AS s JOIN step_dispatches AS d ON d.id = s.dispatch_id WHERE s.id = ?', id);

  // Mid-turn: steered through its runner, read as a chat is, then stopped through its runner.
  const { sessionId: worker } = await call(workers.handlers, 'workers', { action: 'start', taskId: first?.taskId, agent: 'Coder', worktree: 'current' }) as { sessionId: string };
  await hang.prompting;
  expect(await manage('steer', worker, { text: 'Use tabs' })).toEqual({ steered: true });
  expect(hang.steered).toEqual(['Use tabs']);
  expect(await manage('read', worker)).toHaveProperty('items');
  await expect(manage('send', worker, { text: 'Hi' })).rejects.toThrow('is a worker\'s session: steer it instead');
  expect(await manage('stop', worker)).toEqual({ stopped: true });
  expect(session(worker)).toEqual({ state: 'closed', outcome: 'stopped' });

  // Once it has ended, neither act reaches it, and its session is never reopened or woken as a chat.
  expect([await manage('steer', worker, { text: 'More' }), await manage('stop', worker)]).toEqual([{ steered: false }, { stopped: false }]);
  expect(session(worker)).toEqual({ state: 'closed', outcome: 'stopped' });
  expect(row(conn, "SELECT count(*) AS n FROM turns WHERE session_id = ? AND state = 'queued'", worker)).toEqual({ n: 0 });

  // A worker still making its copy is stopped before its runner ever starts.
  const { sessionId: starting } = await call(workers.handlers, 'workers', { action: 'start', taskId: second?.taskId, agent: 'Coder', worktree: 'new' }) as { sessionId: string };
  expect(await manage('stop', starting)).toEqual({ stopped: true });
  expect(session(starting)).toEqual({ state: 'closed', outcome: 'stopped' });
  expect(hang.prompted).toHaveLength(1);
});

test('relay_health uses watchdog deadlines and reports orphaned processes, stuck turns, unscheduled active slices, leaked worktrees, open runs, and mediaTools', async () => {
  const { conn, repo, knowledgeDir, worktrees } = project();
  const at = 100 * 86_400_000;
  const mediaTools = { ffmpeg: true, ffprobe: false, transcriber: 'whisper' };
  const hostCall: HostCall = async () => ({ version: '3.0.0', uptimeMs: 1, updateAvailable: null, diskFreeBytes: 1, mediaTools });
  const tools = composeTools(opsTools({ conn, knowledge: { dir: knowledgeDir, repoDir: repo }, worktrees, host: hostCall, snapshots: () => NO_SNAPSHOTS, now: () => at }));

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
      ('sess-done-chat', 'Lead', 'claude', 'open', NULL, 1, 5, 5);
    -- Active processes: current PID on live session is healthy; dead PID and ended-dispatch PID are orphaned.
    INSERT INTO active_processes (pid, kind, dispatch_id, session_id, command, started_at) VALUES
      (${process.pid}, 'runner', 'patient', 'sess-live', 'claude', 1),
      (999999, 'runner', 'patient', 'sess-live', 'claude', 2),
      (${process.ppid}, 'runner', 'done-disp', 'sess-ended', 'claude', 3);
    -- Turns: 90m turn on 120m-timeout 'patient' is healthy; closed session, 15m chat with no active process, and 6m turn on 5m-timeout 'short-wall' are stuck.
    INSERT INTO turns (session_id, dispatch_id, ordinal, source, state, created_at, started_at) VALUES
      ('sess-live', 'patient', 1, 'user', 'running', ${at - 90 * 60_000}, ${at - 90 * 60_000}),
      ('sess-ended', 'done-disp', 1, 'user', 'running', ${at - 10_000}, ${at - 10_000}),
      ('sess-orphan-turn', NULL, 1, 'user', 'running', ${at - 15 * 60_000}, ${at - 15 * 60_000}),
      ('sess-short-wall', 'short-wall', 1, 'user', 'running', ${at - 6 * 60_000}, ${at - 6 * 60_000});
    -- Build worktrees: ended run and missing path are leaked; existing path and in-progress 'creating' worktree are healthy.
    INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES
      ('wt-healthy', 'run-open', 'build', '${repo}', 'relay/ok', 'abc', 'active', 1),
      ('wt-creating', 'run-open', 'build', '${join(repo, 'creating-dir')}', 'relay/creating', 'abc', 'creating', 2),
      ('wt-ended', 'run-ended', 'build', '${knowledgeDir}', 'relay/old', 'abc', 'active', 3),
      ('wt-missing', 'run-open', 'build', '${join(repo, 'no-such-dir')}', 'relay/gone', 'abc', 'active', 4);
  `);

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
    ],
    openRuns: [{ id: 'run-open', sliceId: S1, activeDispatches: 3 }],
    mediaTools,
  });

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
  const { root, conn, blobs, repo, knowledgeDir } = project();
  const out = join(root, 'vitest.txt');
  writeFileSync(out, VITEST_FAILED);
  conn.prepare('UPDATE project_settings SET check_command = ? WHERE id = 1').run(`cat '${out}'; exit 1`);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, knowledgeDir, pipeline: {} as never, chats: {} as never, host: host().call, now: () => 7 }));

  await call(tools, 'tests_run');

  const run = row(conn, `SELECT id, outcome, exit_code AS exitCode, classification, counts_known AS countsKnown, passed, failed, output_hash AS hash
    FROM check_runs`) as { id: number; hash: string };
  expect(run).toMatchObject({ outcome: 'failed', exitCode: 1, classification: 'tests_failed', countsKnown: 1, passed: 2, failed: 1 });
  expect(blobs.read(run.hash)).toContain('Tests  1 failed | 2 passed (3)');
  expect(row(conn, 'SELECT check_run_id AS id, outcome FROM baselines')).toEqual({ id: run.id, outcome: 'failed' });

  // A check that could not run is kept as a run, but says nothing about HEAD: its baseline stays the last real run.
  conn.prepare('UPDATE project_settings SET check_command = ? WHERE id = 1').run('missing-tool-xyz .');
  await call(tools, 'tests_run');
  expect(row(conn, "SELECT count(*) AS n FROM check_runs WHERE classification = 'did_not_run'")).toEqual({ n: 1 });
  expect(conn.prepare('SELECT check_run_id AS id, outcome FROM baselines').all()).toEqual([{ id: run.id, outcome: 'failed' }]);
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

test('tests_run runs each check, on the repository and on a slice copy, under a test lease and its budget', async () => {
  const { root, conn, blobs, repo, knowledgeDir } = project();
  const copy = join(root, 'copy');
  mkdirSync(copy);
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run-1', '${S3}', 'Three', '{}', 'running', 1, 1);
    INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES ('wt-1', 'run-1', 'build', '${copy}', 'b', 'c', 'ready', 1);
    UPDATE project_settings SET check_command = 'test "$RELAY_CPU_BUDGET" = 2' WHERE id = 1;`);
  const { leases, requests, released } = fakeLeases();
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, knowledgeDir, pipeline: {} as never, chats: {} as never, host: host().call, leases, now: () => 7 }));

  expect(await call(tools, 'tests_run')).toMatchObject({ results: [{ where: 'project', passed: true }] });
  expect(await call(tools, 'tests_run', { sliceId: S3 })).toMatchObject({ results: [{ sliceId: S3, where: 'copy', passed: true }] });
  expect(requests).toEqual(['test', 'test']);
  expect(released).toEqual(['lease-1', 'lease-2']);
  expect(conn.prepare('SELECT cpu_budget AS cpuBudget FROM check_runs ORDER BY id').all()).toEqual([{ cpuBudget: 2 }, { cpuBudget: 2 }]);
});

test('tests_run with wait false answers a job id at once, read back by jobId until its report, whose outputs share one bound, is kept', async () => {
  const { root, conn, blobs, repo, knowledgeDir } = project();
  for (const [n, sliceId] of [[1, S1], [2, S2]] as const) {
    mkdirSync(join(root, `copy-${n}`));
    conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('run-${n}', '${sliceId}', 'x', '{}', 'running', 1, 1);
      INSERT INTO worktrees (id, run_id, kind, path, branch, base_commit, state, created_at) VALUES ('wt-${n}', 'run-${n}', 'build', '${join(root, `copy-${n}`)}', 'b${n}', 'c', 'ready', 1);`);
  }
  conn.prepare('UPDATE project_settings SET check_command = ? WHERE id = 1').run(`node -e "process.stdout.write('x'.repeat(30000))"`);
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, knowledgeDir, pipeline: {} as never, chats: {} as never, host: host().call, now: () => 7 }));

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
  const { root, conn, blobs, repo, knowledgeDir } = project();
  const marker = join(root, 'ran.txt');
  conn.prepare('UPDATE project_settings SET check_command = ? WHERE id = 1').run(`touch '${marker}'`);
  const { leases, requests } = fakeLeases('disk');
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, knowledgeDir, pipeline: {} as never, chats: {} as never, host: host().call, leases, now: () => 7 }));

  await expect(call(tools, 'tests_run')).rejects.toThrow('Could not acquire test lease (disk)');
  expect(requests).toEqual(['test']);
  expect(existsSync(marker)).toBe(false);
  expect(row(conn, 'SELECT count(*) AS n FROM check_runs')).toEqual({ n: 0 });
});

test('draining TestsJobs aborts a running wait: false tests_run job without recording a check run', async () => {
  const { conn, blobs, repo, knowledgeDir } = project();
  conn.prepare('UPDATE project_settings SET check_command = ? WHERE id = 1').run('sleep 30');
  const jobs = new TestsJobs();
  const tools = composeTools(pipelineTools({ conn, repoDir: repo, blobs, knowledgeDir, pipeline: {} as never, chats: {} as never, host: host().call, jobs, now: () => 7 }));

  const started = await call(tools, 'tests_run', { wait: false }) as { jobId: string; state: string };
  expect(started.state).toBe('running');
  await jobs.drain();

  expect(await call(tools, 'tests_run', { jobId: started.jobId })).toEqual({
    jobId: started.jobId, state: 'failed', error: 'The check was stopped before it finished',
  });
  expect(row(conn, 'SELECT count(*) AS n FROM check_runs')).toEqual({ n: 0 });
  await expect(call(tools, 'tests_run', { wait: false })).rejects.toThrow('draining');
});
