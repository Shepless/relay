import { OwnersStore, type BlobStore } from '@relay-v3/storage';
import { expect, test, describe } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { commit, tempRepo, testWorktrees } from '../git/fixture';
import { JobCaller } from '../pipeline/remote';
import { ownerReadTool } from './owner-read';
import { hideFromRemoteSteps } from './remote-bridge';
import { assembleLeadTools } from './lead-tools';
import { ToolServer } from './server';
import { verdictTool } from './verdict';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';

/** The main computer's own copy is never read here, so nothing but the database is real. */
const toolsOn = (stepType: string) => {
  const conn = dispatchProject(stepType);
  const { handlers } = assembleLeadTools({
    conn, blobs: {} as BlobStore, recordsDir: '/nonexistent', repoDir: '/nonexistent', projectId: 'p', bridge: {} as never,
    procedures: {} as never, worktrees: {} as never, reminders: {} as never, snapshots: () => ({}) as never, post: () => false,
  });
  const server = new ToolServer({ ...handlers, verdict: verdictTool(conn) });
  const token = server.grant({ role: 'worker', sessionId: 'w', dispatchId: DISPATCH });
  return { conn, server, token, listed: () => (server.list(token) ?? []).map(({ name }) => name).sort() };
};

const MAIN_COPY = ['git_status', 'preview', 'tests_run'];

test('a step on a worker is not offered the tools that act on the main computer\'s copy, and keeps every other', async () => {
  const { conn, server, token, listed } = toolsOn('agent');
  const local = listed();
  expect(local).toEqual(expect.arrayContaining([...MAIN_COPY, 'task_done', 'artifact']));

  conn.db.exec("UPDATE step_dispatches SET worker_id = 'box'");
  expect(listed()).toEqual(local.filter((name) => !MAIN_COPY.includes(name)));
  for (const name of MAIN_COPY) expect(await server.call(token, name, {})).toEqual({ ok: false, error: `${name} is not available to this session`, unknownTool: true });
  // a session of no step (Lead's) is never on a worker
  expect(server.list(server.grant({ role: 'lead', sessionId: 'l', dispatchId: null }))?.map(({ name }) => name)).toEqual(expect.arrayContaining(MAIN_COPY));
});

test('a pairing session is not offered the repo-root status and test tools, and keeps the rest', async () => {
  const { conn, server } = toolsOn('agent');
  conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Coder', 'claude', 'open', 1, 1); INSERT INTO worktree_sessions (session_id, created_at) VALUES ('pair', 1)");
  const names = () => (server.list(server.grant({ role: 'lead', sessionId: 'pair', dispatchId: null })) ?? []).map(({ name }) => name);
  expect(names()).toEqual(expect.arrayContaining(['preview', 'artifact']));
  expect(names()).not.toEqual(expect.arrayContaining(['git_status']));
  expect(names()).not.toContain('tests_run');
  conn.db.exec("UPDATE worktree_sessions SET discarded_at = 2");
  expect(names()).toEqual(expect.arrayContaining(['git_status', 'tests_run']));
});

test('a review on a worker gives its verdict as a local one does', async () => {
  const { conn, server, token } = toolsOn('review');
  conn.db.exec("UPDATE step_dispatches SET worker_id = 'box'");

  expect(await server.call(token, 'verdict', { verdict: 'approve' })).toEqual({ ok: true, value: { verdict: 'approve' } });
  expect(conn.prepare('SELECT verdict FROM step_dispatches').get()).toEqual({ verdict: 'approve' });
});

test('authorized-owner-read keeps the starting snapshot only for the authenticated remote job', async ({ onTestFinished }) => {
  const { repo, cleanup } = tempRepo();
  onTestFinished(cleanup);
  const conn = dispatchProject();
  onTestFinished(() => conn.db.close());
  conn.db.exec("UPDATE step_dispatches SET worker_id = 'box'");
  const inputCommit = commit(repo, { 'io/run': 'open()', client: 'open()' });
  const head = commit(repo, { client: 'closed()' });
  new OwnersStore(conn).saveApproved(0, head, [
    { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] },
  ], new Map([['io', new Map([['open(', 0]])]]));
  const read = hideFromRemoteSteps(conn, { files_read: ownerReadTool({ conn, repoDir: repo }) }).files_read!;
  const job = new JobCaller('w', DISPATCH, { preTurnHead: inputCommit, path: 'unavailable' }, true);
  const args = { ownerId: 'io' };
  await expect(read(args, job)).resolves.toMatchObject({
    source: 'starting snapshot', inputCommit, paths: ['io/'], total: 1,
    sites: [{ path: 'client', pattern: 'open(', line: 1, column: 1 }], nextCursor: null,
  });
  await expect(read(args, { ...job })).rejects.toThrow(/active job/);
  const pending = read(args, job);
  job.expire();
  await expect(pending).rejects.toThrow(/expired/);
  await expect(read(args, job)).rejects.toThrow(/active job/);
});

describe('owner read tool', () => {
  test('authorized-owner-read scopes live edits and pagination to the caller’s workspace', async ({ onTestFinished }) => {
    const { root, repo, cleanup } = tempRepo();
    onTestFinished(cleanup);
    const conn = dispatchProject();
    onTestFinished(() => conn.db.close());
    const base = commit(repo, { 'io/run': 'open()' });
    new OwnersStore(conn).saveApproved(0, base, [
      { id: 'io', job: 'IO', paths: ['io/'], protectedPatterns: ['open('], pureRoots: [] },
    ], new Map([['io', new Map([['open(', 0]])]]));
    const read = ownerReadTool({ conn, repoDir: repo });
    const args = { ownerId: 'io' };
    const trees = testWorktrees(conn, root, repo);
    const build = await trees.createBuild('r1', 'build');
    const worker = new JobCaller('w', DISPATCH, { path: build.path, preTurnHead: base }, false);
    writeFileSync(join(build.path, 'new'), 'open(); open()');
    const first = await read({ ...args, limit: 1 }, worker);
    expect(first).toMatchObject({ paths: ['io/'], total: 2, sites: [{ path: 'new', column: 1 }] });
    await expect(read({ ...args, root: repo }, worker)).rejects.toThrow(/owner ID/);
    writeFileSync(join(build.path, 'new'), 'open()');
    await expect(read({ ...args, cursor: first.nextCursor }, worker)).rejects.toThrow(/Stale/);

    conn.db.exec("INSERT INTO sessions (id, agent_name, runner_kind, state, created_at, updated_at) VALUES ('pair', 'Coder', 'claude', 'open', 1, 1)");
    const pair = await trees.createPair('pair');
    const chat = { role: 'chat', sessionId: 'pair', dispatchId: null } as const;
    writeFileSync(join(pair.path, 'client'), 'open()');
    await expect(read(args, chat)).resolves.toMatchObject({ total: 1, sites: [{ path: 'client' }] });
    await expect(read(args, { role: 'lead', sessionId: 'lead', dispatchId: null })).resolves.toMatchObject({ total: 0 });
    await trees.discardPair('pair');
    await expect(read(args, chat)).rejects.toThrow(/workspace/);
  });
});
