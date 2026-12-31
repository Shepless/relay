import { OwnersStore } from '@relay-v3/storage';
import { writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { expect, test } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { commit, tempRepo, testWorktrees } from '../git/fixture';
import { JobCaller } from '../pipeline/remote';
import { ownerReadTool } from './owner-read';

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
