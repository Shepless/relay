// Lead's project-local tools (pipeline, ops and coordination) against a real `project.db`, a real git repository, a
// real knowledge folder and real ACP sessions over an in-memory runner; only the host across the IPC hop is answered here.
import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
import { execFileSync } from 'node:child_process';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import { mockRunner } from '../acp/fixture';
import { commit, sh, tempRepo, testWorktrees } from '../git/fixture';
import { MergeQueue, ToolServer } from '../index';
import { loadPacks } from '../knowledge/packs';
import { PipelineCoordinator } from '../pipeline/coordinator';
import { scriptedAdapters } from '../pipeline/fixture';
import { chatHandlers } from '../views/chat-handlers';
import { ChatQueue } from '../views/chat-queue';
import { ChatReads } from '../views/chat-reads';
import { ChatWrites } from '../views/chat-writes';
import { coordTools } from './coord-tools';
import { opsTools } from './ops-tools';
import { pipelineTools, type HostCall } from './pipeline-tools';
import type { ToolCaller, ToolHandler } from './server';

const M1 = '00000000-0000-4000-8000-0000000000a1';
const M2 = '00000000-0000-4000-8000-0000000000a2';
const [S1, S2, S3] = ['00000000-0000-4000-8000-000000000001', '00000000-0000-4000-8000-000000000002', '00000000-0000-4000-8000-000000000003'];
const LEAD = '00000000-0000-4000-8000-00000000000f';
const lead: ToolCaller = { role: 'lead', readOnly: false, sessionId: LEAD, dispatchId: null };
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

test('the 13 pipeline tools work the real pipeline, roadmap, settings, chats and check through their own procedures', async () => {
  const { conn, blobs, repo, knowledgeDir, worktrees } = project();
  const { adapters } = scriptedAdapters({ build: ['hang'] });
  const pipeline = new PipelineCoordinator({
    conn, steps: adapters, worktrees, snapshots: () => NO_SNAPSHOTS, settled: () => Promise.resolve(),
    mergeQueue: new MergeQueue({ conn, worktrees, retest: () => Promise.resolve(true) }),
    release: { notes: () => Promise.resolve({ notes: '', version: '1' }), check: () => Promise.resolve(), publish: { publish: ({ version }) => Promise.resolve({ version, commitId: null }) } },
  });
  cleanups.push(() => pipeline.close());
  const queue = new ChatQueue(conn, blobs, () => 5);
  const chats = chatHandlers(new ChatReads(conn, (hash) => blobs.read(hash)), new ChatWrites(conn, queue, () => 5), queue);
  const { call: hostCall, calls } = host();
  const tools = pipelineTools({ conn, repoDir: repo, knowledgeDir, pipeline: pipeline.handlers, chats, host: hostCall, now: () => 7 });
  const sliceState = (id: string) => row(conn, 'SELECT state FROM slices WHERE id = ?', id);

  // Building queues the slice; marking it not done puts it back; stopping and trying again reach the coordinator too.
  expect(await call(tools, 'slice_build', { sliceId: S1 })).toEqual({ queued: [S1] });
  expect(sliceState(S1)).toEqual({ state: 'queued' });
  await call(tools, 'slice_mark', { sliceId: S1, as: 'not_done', reason: 'Plan changed' });
  expect(sliceState(S1)).toEqual({ state: 'planned' });
  expect(await call(tools, 'slice_build', { milestoneId: M1 })).toEqual({ queued: [S1, S2] });
  await call(tools, 'slice_stop', { sliceId: S2 });
  await expect(call(tools, 'try_again', { milestoneId: M2 })).resolves.toEqual({ ok: true });
  await expect(call(tools, 'slice_revert', { sliceId: S3 })).rejects.toThrow();
  await expect(call(tools, 'slice_build', { sliceId: S1, milestoneId: M1 })).rejects.toThrow('either sliceId or milestoneId');

  // A slice moved into M2 after S3, then to the front of M1's end: both milestones are re-numbered in one transaction.
  expect(await call(tools, 'slice_move', { sliceId: S1, to: M2, after: S3 })).toEqual({ sliceId: S1, milestoneId: M2, position: 2 });
  await call(tools, 'slice_move', { sliceId: S2, to: M2, after: S3 });
  expect(conn.prepare(`SELECT id, position FROM slices WHERE milestone_id = ? ORDER BY position`).all(M2)).toEqual([{ id: S3, position: 1 }, { id: S2, position: 2 }, { id: S1, position: 3 }]);
  await expect(call(tools, 'slice_move', { sliceId: S1, to: M1, after: S3 })).rejects.toThrow('is not in milestone');

  // Investigations take canonical UUID ids, numbered per milestone, and are answered by that id.
  const first = await call(tools, 'investigation_save', { milestoneId: M1, question: 'Which tables?', mode: 'spike', task: 'Read the schema' }) as { investigationId: string; n: number };
  const second = await call(tools, 'investigation_save', { milestoneId: M1, question: 'Which index?' }) as { investigationId: string; n: number };
  expect(first.investigationId).toMatch(/^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/);
  expect([first.n, second.n]).toEqual([1, 2]);
  await call(tools, 'investigation_save', { milestoneId: M1, investigationId: first.investigationId, answer: 'Twenty-six', shortAnswer: '26' });
  expect(row(conn, 'SELECT question, mode, short_answer AS short, answered_at AS at FROM investigations WHERE id = ?', first.investigationId))
    .toEqual({ question: 'Which tables?\n\nTask: Read the schema', mode: 'spike', short: '26', at: 7 });

  // The check runs on the repository (a slice never built runs there too), and the project's run becomes HEAD's baseline.
  const tests = await call(tools, 'tests_run') as { results: { passed: boolean; where: string }[] };
  expect(tests.results).toMatchObject([{ passed: true, where: 'project', sliceId: null }]);
  expect(row(conn, 'SELECT commit_id AS commitId, outcome FROM baselines')).toEqual({ commitId: sh(repo, 'rev-parse', 'HEAD'), outcome: 'passed' });
  expect(await call(tools, 'tests_run', { sliceId: S3 })).toMatchObject({ results: [{ sliceId: S3, passed: true }] });
  expect(conn.prepare('SELECT slice_id AS sliceId, outcome FROM check_runs ORDER BY id').all()).toEqual([{ sliceId: null, outcome: 'passed' }, { sliceId: S3, outcome: 'passed' }]);

  // House rules: the project's in project.db, a note added below them; the app's through the host.
  await call(tools, 'house_rules', { scope: 'project', text: '- Keep it small' });
  expect(await call(tools, 'house_rules', { scope: 'project', note: 'No new tables' })).toEqual({ scope: 'project', content: '- Keep it small\n- No new tables\n' });
  expect(await call(tools, 'house_rules', { scope: 'app', note: 'Be kind' })).toEqual({ scope: 'app', content: '- Be kind\n' });
  expect(calls.map((each) => (each as { input: { op: string } }).input.op)).toEqual(['get', 'set']);

  // The release recipe, and the set-up items derived from it, the check, the rules and the knowledge folder.
  expect(await call(tools, 'release_recipe_save', { how: 'command', command: 'npm publish' })).toEqual({ recipe: { kind: 'command', command: 'npm publish' } });
  expect(await call(tools, 'release_recipe_save', { how: 'found' })).toEqual({ recipe: { kind: 'command', command: 'npm publish' } });
  await call(tools, 'project_setup', { do: 'not_now', id: 'knowledge' });
  await call(tools, 'project_setup', { do: 'note', id: 'knowledge', value: 'After M2' });
  const setup = await call(tools, 'project_setup', { do: 'fix', id: 'check', value: 'true' }) as { items: unknown[] };
  expect(setup.items).toEqual([
    { id: 'check', title: 'The project check', done: true, state: null, note: null },
    { id: 'release', title: 'How the project is released', done: true, state: null, note: null },
    { id: 'rules', title: 'House rules', done: true, state: null, note: null },
    { id: 'knowledge', title: 'Knowledge topics', done: false, state: 'not_now', note: 'After M2' },
  ]);
  await call(tools, 'project_setup', { do: 'forget', id: 'knowledge' });
  expect(row(conn, "SELECT count(*) AS n FROM standing_consents WHERE key LIKE 'setup:%'")).toEqual({ n: 0 });

  // Chats: renamed, told, read, marked done; a need it raised dismissed.
  await call(tools, 'chat_manage', { do: 'title', chats: [LEAD], text: 'Planning' });
  await call(tools, 'chat_manage', { do: 'tell', chats: [LEAD], text: 'Carry on' });
  await call(tools, 'chat_manage', { do: 'done', chats: [LEAD] });
  const listed = await call(tools, 'chat_manage', { do: 'list' }) as { chats: { title: string }[] };
  expect(listed.chats.map((chat) => chat.title)).toEqual([]);
  await call(tools, 'chat_manage', { do: 'reopen', chats: [LEAD] });
  expect(((await call(tools, 'chat_manage', { do: 'list' })) as { chats: { title: string }[] }).chats.map((chat) => chat.title)).toEqual(['Planning']);
  await expect(call(tools, 'chat_manage', { do: 'keep', chats: [LEAD] })).rejects.toThrow('cannot keep');
  conn.db.exec(`UPDATE sessions SET state = 'needs_user' WHERE id = '${LEAD}'`);
  expect(await call(tools, 'needs_dismiss', { chat: LEAD })).toEqual({ dismissed: 1 });
  expect(row(conn, 'SELECT state FROM sessions WHERE id = ?', LEAD)).toEqual({ state: 'idle' });
});

test('the 9 ops tools keep valid v3 topics, read and tidy real git, advise from the rollups and report Relay\'s health', async () => {
  const { conn, repo, root, knowledgeDir, worktrees } = project();
  const { call: hostCall } = host();
  const tools = opsTools({ conn, knowledge: { dir: knowledgeDir, repoDir: repo }, worktrees, host: hostCall, snapshots: () => NO_SNAPSHOTS, now: () => 100 * 86_400_000 });

  // A topic for paths, one for no one in particular (given to Lead), a file written, and a pack.md that would not read refused
  // and put back as it was; a bad file name or a pack.md given both whole and by its fields is refused before anything is written.
  expect(await call(tools, 'topic_save', { title: 'Storage Rules', covers: ['*.sql', 'packages/storage/**'], description: 'Tables.', reviewers: ['Ann'] }))
    .toEqual({ topic: 'storage-rules', created: true, notKept: ['reviewers'] });
  await call(tools, 'topic_save', { topic: 'reference', title: 'Reference', description: 'On demand.' });
  expect(await call(tools, 'topic_save', { topic: 'reference', file: 'tables.md', text: '# Tables\n' })).toEqual({ topic: 'reference', file: 'tables.md' });
  const referenceHead = readFileSync(join(knowledgeDir, 'reference', 'pack.md'), 'utf8');
  await expect(call(tools, 'topic_save', { topic: 'reference', file: 'pack.md', text: 'no head' })).rejects.toThrow('no frontmatter');
  await expect(call(tools, 'topic_save', { topic: 'reference', title: 'Renamed', file: 'pack.md', text: referenceHead })).rejects.toThrow('not both');
  expect(readFileSync(join(knowledgeDir, 'reference', 'pack.md'), 'utf8')).toBe(referenceHead);
  await expect(call(tools, 'topic_save', { title: 'Loose', file: 'notes.txt', text: 'x' })).rejects.toThrow('Markdown (.md)');
  expect(existsSync(join(knowledgeDir, 'loose'))).toBe(false);
  await expect(call(tools, 'topic_write', { topic: '../escape', file: 'x.md', text: 'x' })).rejects.toThrow('plain name');
  await expect(call(tools, 'topic_save', { topic: 'storage-rules', covers: ['*.sql\nroles: x'] })).rejects.toThrow('one non-empty line');
  await expect(call(tools, 'topic_split', { from: 'reference', files: ['pack.md'], title: 'Head', description: 'x' })).rejects.toThrow('no files to split out');
  expect(loadPacks(knowledgeDir)).toMatchObject({
    invalid: [],
    packs: [
      { name: 'reference', title: 'Reference', roles: ['lead'], paths: [], everyone: false, text: 'On demand.\n\n# Tables' },
      { name: 'storage-rules', title: 'Storage Rules', paths: ['*.sql', 'packages/storage/**'], roles: [] },
    ],
  });

  // Split a file out into a new topic, then merge the reference topic into the storage one.
  expect(await call(tools, 'topic_split', { from: 'reference', files: ['tables.md', 'tables.md'], title: 'Tables', description: 'Every table.' }))
    .toEqual({ topic: 'tables', from: 'reference', files: ['tables.md'] });
  await call(tools, 'topic_merge', { from: 'reference', into: 'storage-rules' });
  const { packs } = loadPacks(knowledgeDir);
  expect(packs.map((pack) => [pack.name, pack.roles, pack.text])).toEqual([
    ['storage-rules', ['lead'], 'Tables.\n\nOn demand.'],
    ['tables', ['lead'], 'Every table.\n\n# Tables'],
  ]);
  expect(existsSync(join(knowledgeDir, 'reference'))).toBe(false);
  const status = await call(tools, 'knowledge_status', { check: true, deep: true }) as { topics: unknown[]; invalid: unknown[] };
  expect(status.topics).toEqual([
    { topic: 'storage-rules', title: 'Storage Rules', paths: ['*.sql', 'packages/storage/**'], roles: ['lead'], everyone: false, standing: 'unverified', changed: [], files: ['pack.md', 'reference.md'] },
    { topic: 'tables', title: 'Tables', paths: [], roles: ['lead'], everyone: false, standing: 'unverified', changed: [], files: ['pack.md', 'tables.md'] },
  ]);
  await expect(call(tools, 'knowledge_status', { refresh: 'all' })).rejects.toThrow('No model is set for knowledge refresh');

  // git: what it holds, a stash dropped by name only, a copy Relay made removed (row, folder and branch), a first commit only where none is.
  writeFileSync(join(repo, 'shared.txt'), 'changed\n');
  sh(repo, 'stash', 'push', '--quiet');
  conn.db.exec(`INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES ('${M1}', '${S1}', 'Build', '{}', 'active', 1, 1)`);
  const copy = await worktrees.createBuild(M1, 'relay/one');
  commit(copy.path, { 'one.txt': 'one\n' }, 'one');
  const git = await call(tools, 'git_status') as { branch: string; hasCommit: boolean; stashes: string[]; copies: { id: string }[] };
  expect([git.branch, git.hasCommit, git.stashes.length, git.copies.map((each) => each.id)]).toEqual(['main', true, 1, [copy.id]]);
  expect(await call(tools, 'git_status', { sliceId: S1 })).toMatchObject({ copy: { id: copy.id, branch: 'relay/one' }, status: [], commits: [expect.stringContaining('one')] });
  await expect(call(tools, 'git_tidy', { do: 'drop_stash', stash: 'HEAD; rm -rf /' })).rejects.toThrow('stash@{0}');
  await call(tools, 'git_tidy', { do: 'drop_stash', stash: 'stash@{0}' });
  await expect(call(tools, 'git_tidy', { do: 'remove_copy', copy: 'not-a-copy' })).rejects.toThrow('copy Relay made');
  await call(tools, 'git_tidy', { do: 'remove_copy', copy: copy.id });
  expect([existsSync(copy.path), sh(repo, 'stash', 'list'), sh(repo, 'branch', '--list', 'relay/one')]).toEqual([false, '', '']);
  await expect(call(tools, 'git_tidy', { do: 'commit_first' })).rejects.toThrow('already has a commit');
  const fresh = join(root, 'fresh');
  mkdirSync(fresh);
  execFileSync('git', ['init', '--quiet', '-b', 'main'], { cwd: fresh });
  for (const [key, value] of [['user.name', 'Relay Test'], ['user.email', 'test@relay.invalid'], ['commit.gpgsign', 'false']]) sh(fresh, 'config', key as string, value as string);
  writeFileSync(join(fresh, 'a.txt'), 'a\n');
  const freshTools = opsTools({ conn, knowledge: { dir: knowledgeDir, repoDir: fresh }, worktrees, host: hostCall, snapshots: () => NO_SNAPSHOTS });
  expect(await call(freshTools, 'git_tidy', { do: 'commit_first', message: 'Start' })).toEqual({ commit: sh(fresh, 'rev-parse', 'HEAD') });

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
  expect(await call(tools, 'efficiency_suggestions')).toMatchObject({ suggestions: [bottleneck] });
  expect(await call(tools, 'efficiency_suggestions', { workflowSlug: 'feature' })).toMatchObject({ suggestions: [] });

  // Health: a dispatch quiet for an hour, a slice held for the owner, the baseline, the server; dismissed and remembered.
  conn.db.exec(`INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES ('quiet', '${M1}', 'review', 'review', 'running', ${100 * day - 3_600_000}, 1);
    UPDATE slices SET hold_kind = 'owner', hold_reason = '{"kind":"owner"}' WHERE id = '${S2}'`);
  expect(await call(tools, 'relay_health')).toMatchObject({
    stuckDispatches: [{ id: 'quiet' }], unreadableTopics: [], baseline: null, heldSlices: [{ id: S2, holdKind: 'owner' }],
    server: { version: '3.0.0' }, dismissedAt: null,
  });
  await call(tools, 'relay_health', { dismiss: true });
  expect(await call(tools, 'relay_health')).toMatchObject({ dismissedAt: 100 * day });
  expect(readFileSync(join(knowledgeDir, 'tables', 'pack.md'), 'utf8')).toMatch(/^---\ntitle: Tables\nroles:\n {2}- 'lead'\n---\n/);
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

/** Lead's coordination tools over `spawn`, drained after the test; `mailed` counts each mail kept. */
function coordinator(places: Pick<ReturnType<typeof project>, 'conn' | 'blobs' | 'repo' | 'worktrees'>, spawn: ReturnType<typeof runner>['spawn'], onMail: (sessionId: string) => void) {
  const tools = coordTools({
    conn: places.conn, blobs: places.blobs, repoDir: places.repo, worktrees: places.worktrees, spawn,
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ quota: null, agents: [{ name: 'Coder', role: 'build', readOnly: false, instructions: 'You write code.' }] as never }),
    onMail, now: () => 50,
  });
  cleanups.push(() => tools.drain());
  return tools;
}

test('the 13 coordination tools keep runs, tasks, gates, workers and mail in project.db, bound the inbox and abort workers on drain', async () => {
  const { conn, blobs, repo, worktrees } = project();
  const mailed: string[] = [];
  let arrived: () => void = () => undefined;
  const coordinate = (spawn: ReturnType<typeof runner>['spawn']) => coordinator({ conn, blobs, repo, worktrees }, spawn, (sessionId) => (mailed.push(sessionId), arrived()));
  const mail = () => new Promise<void>((resolve) => (arrived = resolve));
  const done = runner('Built it.');
  const { handlers: tools } = coordinate(done.spawn);

  const { runId } = await call(tools, 'run_create', { objective: 'Ship the parser' }) as { runId: string };
  const { taskId: parse } = await call(tools, 'task_create', { runId, title: 'Parse', spec: 'Write the parser' }) as { taskId: string };
  const { taskId: review } = await call(tools, 'task_create', { runId, title: 'Review', spec: 'Review it', role: 'review', dependsOn: [parse] }) as { taskId: string };
  await expect(call(tools, 'task_create', { runId, title: 'Bad', spec: 'x', dependsOn: [`${runId}/t9`] })).rejects.toThrow('No task');
  await expect(call(tools, 'worker_start', { taskId: review, agent: 'Coder' })).rejects.toThrow(`waits for ${parse}`);

  // A worker runs the task in its own session and dispatch, on Lead's route, and reports back by mail.
  const reported = mail();
  const { dispatchId, sessionId: worker } = await call(tools, 'worker_start', { taskId: parse, agent: 'Coder', worktree: 'current' }) as { dispatchId: string; sessionId: string };
  await reported;
  expect(done.prompted).toEqual(['You write code.\n\n# Parse\n\nWrite the parser']);
  expect(row(conn, 'SELECT run_id AS runId, step_name AS step, runner_kind AS runner, model_id AS model, outcome FROM step_dispatches WHERE id = ?', dispatchId))
    .toEqual({ runId, step: parse, runner: 'claude', model: 'opus', outcome: 'succeeded' });
  expect(row(conn, 'SELECT agent_name AS agent, parent_session_id AS parent, dispatch_id AS dispatch, state FROM sessions WHERE id = ?', worker))
    .toEqual({ agent: 'Coder', parent: LEAD, dispatch: dispatchId, state: 'closed' });
  expect(await call(tools, 'worker_read', { dispatchId, limit: 5 })).toMatchObject({ state: 'succeeded', items: [{ kind: 'assistant_message', text: 'Built it.' }] });
  await expect(call(tools, 'worker_read', { dispatchId }, { ...lead, sessionId: worker })).rejects.toThrow('of yours');

  // Mail: the report unread once, then read; a message to the worker, its answer to its coordinator, and a reply.
  const inbox = await call(tools, 'inbox') as { messages: { id: number; kind: string; body: string }[] };
  expect(inbox.messages).toMatchObject([{ kind: 'report', body: expect.stringContaining(`Task ${parse} "Parse" completed`) }]);
  expect(inbox.messages[0]?.body).toContain('Built it.');
  expect(await call(tools, 'inbox')).toEqual({ messages: [] });
  expect(await call(tools, 'inbox', { includeRead: true, limit: 1 })).toMatchObject({ messages: [{ kind: 'report', readAt: 50 }] });
  await call(tools, 'send', { to: dispatchId, subject: 'Next', body: 'Add tests' });
  const asWorker: ToolCaller = { role: 'worker', readOnly: false, sessionId: worker, dispatchId: dispatchId as ToolCaller['dispatchId'] };
  const { messageId } = await call(tools, 'send', { to: 'coordinator', subject: 'Question', body: 'Which runner?' }, asWorker) as { messageId: number };
  await call(tools, 'reply', { messageId: String(messageId), body: 'Vitest' });
  expect(await call(tools, 'inbox', {}, asWorker)).toMatchObject({ messages: [{ kind: 'message', body: 'Next\n\nAdd tests' }, { kind: 'reply', body: 'Vitest' }] });
  expect(mailed).toEqual([LEAD, worker, LEAD, worker]);

  // A gate a worker raises blocks its task until Lead resolves it; the state lives in project.db, so a new instance sees it.
  const { gateId } = await call(tools, 'gate_create', { taskId: review, question: 'Strict mode?', options: ['Yes', 'No'] }, asWorker) as { gateId: string };
  await expect(call(tools, 'worker_start', { taskId: review, agent: 'Coder' })).rejects.toThrow('open decision gate');
  const { handlers: restarted } = coordinate(runner('', true).spawn);
  expect(await call(restarted, 'gate_resolve', { gateId, resolution: 'Yes' })).toEqual({ gateId, resolution: 'Yes' });
  await expect(call(restarted, 'gate_resolve', { gateId, resolution: 'No' })).rejects.toThrow('already resolved');

  // A worker that never ends is stopped; one still running when the engine drains is aborted, and both are recorded.
  const stopped = await call(restarted, 'worker_start', { taskId: review, agent: 'Coder', worktree: 'current' }) as { dispatchId: string };
  await expect(call(restarted, 'run_finish', { runId, outcome: 'completed' })).rejects.toThrow('still has workers running');
  expect(await call(restarted, 'worker_stop', { dispatchId: stopped.dispatchId })).toEqual({ stopped: stopped.dispatchId, wasRunning: true });
  expect(row(conn, 'SELECT outcome FROM step_dispatches WHERE id = ?', stopped.dispatchId)).toEqual({ outcome: 'stopped' });
  const hanging = coordinate(runner('', true).spawn);
  const consulted = await call(hanging.handlers, 'consult', { agent: 'Coder', question: 'Is it safe?' }) as { sessionId: string };
  const again = await call(hanging.handlers, 'worker_start', { taskId: review, agent: 'Coder', worktree: 'current' }) as { dispatchId: string };
  await hanging.drain();
  expect(row(conn, 'SELECT outcome FROM step_dispatches WHERE id = ?', again.dispatchId)).toEqual({ outcome: 'stopped' });
  expect(row(conn, 'SELECT state FROM sessions WHERE id = ?', consulted.sessionId)).toEqual({ state: 'closed' });
  expect(row(conn, "SELECT body FROM agent_mail WHERE kind = 'consult'")).toEqual({ body: expect.stringContaining('Coder could not answer "Is it safe?"') });
  await expect(call(hanging.handlers, 'consult', { agent: 'Coder', question: 'More?' })).rejects.toThrow('draining');

  // The project check on the run's copy (here the repository), its result mailed; then the run finishes.
  const checked = mail();
  expect(await call(tools, 'check_start', { runId })).toMatchObject({ started: 'test -f shared.txt', where: 'project' });
  await checked;
  expect(row(conn, "SELECT body FROM agent_mail WHERE kind = 'check'")).toEqual({ body: expect.stringContaining('The project check passed') });
  expect(await call(tools, 'run_finish', { runId, outcome: 'completed', summary: 'Parser shipped' })).toEqual({ runId, outcome: 'completed' });
  expect(row(conn, "SELECT state, ended_at AS endedAt, json_extract(pipeline_json, '$.summary') AS summary FROM runs WHERE id = ?", runId))
    .toEqual({ state: 'completed', endedAt: 50, summary: 'Parser shipped' });
  await expect(call(tools, 'task_create', { runId, title: 'Late', spec: 'x' })).rejects.toThrow('has finished');
});

test('workers started together share the run\'s one copy, a new copy stays a worker\'s own, and only a finished worker session is taken up again', async () => {
  const places = project();
  const { conn } = places;
  let reports = 0;
  let arrived: () => void = () => undefined;
  const reported = (count: number) => new Promise<void>((resolve) => (arrived = () => void (reports >= count && resolve()), arrived()));
  const done = runner('Done.');
  const { handlers: tools } = coordinator(places, done.spawn, () => (reports += 1, arrived()));
  const { runId } = await call(tools, 'run_create', { objective: 'Copies' }) as { runId: string };
  const tasks: string[] = [];
  for (const title of ['Own', 'First', 'Second', 'Followed', 'Busy']) tasks.push((await call(tools, 'task_create', { runId, title, spec: title }) as { taskId: string }).taskId);

  // A worker on a new copy first; then two on the run's copy at once, which make it once and never join the private one.
  const alone = await call(tools, 'worker_start', { taskId: tasks[0], agent: 'Coder', worktree: 'new' }) as { sessionId: string };
  await reported(1);
  await Promise.all([call(tools, 'worker_start', { taskId: tasks[1], agent: 'Coder' }), call(tools, 'worker_start', { taskId: tasks[2], agent: 'Coder', worktree: 'run' })]);
  await reported(3);
  const copies = conn.prepare("SELECT path, branch FROM worktrees WHERE run_id = ? AND removed_at IS NULL").all(runId) as { path: string; branch: string }[];
  const shared = copies.find((copy) => copy.branch === `relay/run-${runId.slice(0, 8)}`);
  expect(copies).toHaveLength(2);
  expect(done.cwds).toEqual([copies.find((copy) => copy !== shared)?.path, shared?.path, shared?.path]);
  expect(conn.prepare('SELECT outcome FROM step_dispatches WHERE run_id = ?').all(runId)).toEqual(Array(3).fill({ outcome: 'succeeded' }));

  // The finished worker session is taken up again, open once more; while it works it is never taken up a second time.
  const { handlers: hanging } = coordinator(places, runner('', true).spawn, () => undefined);
  const again = await call(hanging, 'worker_start', { taskId: tasks[3], agent: 'Coder', worktree: 'current', sessionId: alone.sessionId }) as { dispatchId: string };
  expect(row(conn, 'SELECT dispatch_id AS dispatch, state, ended_at AS endedAt FROM sessions WHERE id = ?', alone.sessionId)).toEqual({ dispatch: again.dispatchId, state: 'open', endedAt: null });
  await expect(call(hanging, 'worker_start', { taskId: tasks[4], agent: 'Coder', worktree: 'current', sessionId: alone.sessionId })).rejects.toThrow('still working');
  expect(row(conn, 'SELECT dispatch_id AS dispatch FROM sessions WHERE id = ?', alone.sessionId)).toEqual({ dispatch: again.dispatchId });
});

test('chat_manage reads, steers mid-turn and stops a worker by its session, from its start, and never wakes a worker\'s session as a chat', async () => {
  const places = project();
  const { conn, blobs, repo, knowledgeDir } = places;
  const hang = runner('', true);
  const workers = coordinator(places, hang.spawn, () => undefined);
  const queue = new ChatQueue(conn, blobs, () => 5);
  const chats = chatHandlers(new ChatReads(conn, (hash) => blobs.read(hash)), new ChatWrites(conn, queue, () => 5), queue);
  const tools = pipelineTools({ conn, repoDir: repo, knowledgeDir, pipeline: {} as never, chats, workers, host: host().call });
  const { runId } = await call(workers.handlers, 'run_create', { objective: 'Steer' }) as { runId: string };
  const [first, second] = [await call(workers.handlers, 'task_create', { runId, title: 'One', spec: 'One' }), await call(workers.handlers, 'task_create', { runId, title: 'Two', spec: 'Two' })] as { taskId: string }[];
  const manage = async (act: string, session: string, more: Record<string, unknown> = {}) =>
    ((await call(tools, 'chat_manage', { do: act, chats: [session], ...more })) as { results: { result: unknown }[] }).results[0]?.result;
  const session = (id: string) => row(conn, 'SELECT s.state, d.outcome FROM sessions AS s JOIN step_dispatches AS d ON d.id = s.dispatch_id WHERE s.id = ?', id);

  // Mid-turn: steered through its runner, read as a chat is, then stopped through its runner.
  const { sessionId: worker } = await call(workers.handlers, 'worker_start', { taskId: first?.taskId, agent: 'Coder', worktree: 'current' }) as { sessionId: string };
  await hang.prompting;
  expect(await manage('steer', worker, { text: 'Use tabs' })).toEqual({ steered: true });
  expect(hang.steered).toEqual(['Use tabs']);
  expect(await manage('read', worker)).toHaveProperty('items');
  expect(await manage('stop', worker)).toEqual({ stopped: true });
  expect(session(worker)).toEqual({ state: 'closed', outcome: 'stopped' });

  // Once it has ended, neither act reaches it, and its session is never reopened or woken as a chat.
  expect([await manage('steer', worker, { text: 'More' }), await manage('stop', worker)]).toEqual([{ steered: false }, { stopped: false }]);
  expect(session(worker)).toEqual({ state: 'closed', outcome: 'stopped' });
  expect(row(conn, "SELECT count(*) AS n FROM turns WHERE session_id = ? AND state = 'queued'", worker)).toEqual({ n: 0 });

  // A worker still making its copy is stopped before its runner ever starts.
  const { sessionId: starting } = await call(workers.handlers, 'worker_start', { taskId: second?.taskId, agent: 'Coder', worktree: 'new' }) as { sessionId: string };
  expect(await manage('stop', starting)).toEqual({ stopped: true });
  expect(session(starting)).toEqual({ state: 'closed', outcome: 'stopped' });
  expect(hang.prompted).toHaveLength(1);
});
