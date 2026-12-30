import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ciFingerprint, parsePrDetailResponse, type RpcOutput } from '@relay-v3/contract';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { sh, tempRepo, testWorktrees } from '../git/fixture';
import type { RunCommand } from '../git/github';
import { PipelineCoordinator, type CoordinatorOptions } from '../pipeline/coordinator';
import { readSliceDelivery } from '../pipeline/delivery-target';
import { testProject, workflow } from '../pipeline/fixture';
import { WorkStarter } from '../sources/start';
import { ChatQueue } from '../views/chat-queue';
import { ChatWrites } from '../views/chat-writes';
import type { Snapshots } from '../views/session';
import { WorktreeSessionService } from '../worktree-sessions/service';
import { GithubActions } from './github-actions';

// Replies are the verbatim captures in the contract's fixtures (cli/cli); the captured pull request lacks the `headRefName`
// the detail query asks for, so its branch is added, and the single-issue reply is the captured search node plus body and comments.
const fixture = (name: string): unknown => JSON.parse(readFileSync(new URL(`../../../contract/src/fixtures/github/${name}.json`, import.meta.url), 'utf8'));
const PR_DETAIL = fixture('pr-detail');
const PR_REPLY = (() => {
  const reply = structuredClone(PR_DETAIL) as { data: { repository: { pullRequest: Record<string, unknown> } } };
  reply.data.repository.pullRequest.headRefName = 'fix-branch';
  return reply;
})();
const searchNode = (fixture('issue-search') as { data: { search: { nodes: Record<string, unknown>[] } } }).data.search.nodes[2]!;
const ISSUE_REPLY = { data: { node: { ...searchNode, authorAssociation: 'MEMBER', body: 'Shows the wrong branch.', comments: { totalCount: 0, nodes: [] } } } };

let repo: ReturnType<typeof tempRepo>;
let records = '';
beforeEach(() => {
  repo = tempRepo();
  records = mkdtempSync(join(tmpdir(), 'github-pairing-'));
});
afterEach(() => {
  repo.cleanup();
  rmSync(records, { recursive: true, force: true });
});

async function subject() {
  const conn = testProject();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const pipeline = new PipelineCoordinator({
    conn, worktrees, now: () => 5, mergeQueue: { on: () => undefined, resume: () => undefined },
    snapshots: () => ({ workflows: { workflows: [workflow('quick')], catalog: [] }, quota: { subscriptions: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const service = new WorktreeSessionService(conn, worktrees, pipeline, async () => undefined);
  // The pull request's head: a commit one step past main, as fetched from origin.
  const prHead = sh(repo.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'pr head');
  const run: RunCommand = (command, args) => {
    if (command === 'git') return Promise.resolve({ ok: true, stdout: 'git@github.com:cli/cli.git\n' });
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    return Promise.resolve({ ok: true, stdout: JSON.stringify(query.includes('pullRequest(number') ? PR_REPLY : ISSUE_REPLY) });
  };
  const github = new GithubActions({
    conn, recordsDir: join(records, 'records'), repoDir: '/repo', now: () => 5, run, starter: new WorkStarter(conn, pipeline, () => null, () => 5, service),
    chats: new ChatWrites(conn, new ChatQueue(conn, {} as never, () => 5), () => 5), kick: () => undefined,
    fetchBranch: (branch) => Promise.resolve(branch === 'fix-branch' ? prHead : null),
  });
  return { conn, service, github, prHead };
}

// The agent's first reply, queued with the brief, has been given by the time the owner hands off.
const finishReplies = (conn: Awaited<ReturnType<typeof subject>>['conn']): void => void conn.db.exec("UPDATE turns SET state = 'done'");

const started = (out: unknown) => (out as Extract<RpcOutput<'external.react'>, { op: 'started' }>).started;

test('a pull-request alert paired on the pull request\'s head hands off as a fix that lands on that same open pull request', async () => {
  const { conn, service, github, prHead } = await subject();
  const fingerprint = ciFingerprint((parsePrDetailResponse(PR_DETAIL) as { ok: true; value: Parameters<typeof ciFingerprint>[0] }).value) as string;
  const pair = started(await github.reactToPullAlert({ requestId: 'pr1', prNumber: 15247, alertKind: 'github_ci', fingerprint, action: 'worktree', includeOutsiderCommentIds: [] }));
  const workspace = service.liveWorkspace(pair.sessionId as string);
  expect(sh(workspace.path, 'rev-parse', 'HEAD')).toBe(prHead);
  writeFileSync(join(workspace.path, 'fix.txt'), 'fixed');
  finishReplies(conn);

  const { sliceId } = await service.handOff(pair.sessionId as string);
  // The delivery rule merge-queue reads: push onto the pull request's own branch, never a new pull request of its own.
  expect(readSliceDelivery(conn, sliceId)?.prFix).toMatchObject({ number: 15247, branch: 'fix-branch' });
  expect(conn.prepare('SELECT path FROM record_attachments WHERE slice_id = ?').all(sliceId)).toEqual([{ path: expect.stringMatching(/^reports\/external_.*\.md$/) }]);
});

test('an issue paired in a workspace attaches its saved snapshot and keeps its link on the handed-off slice', async () => {
  const { conn, service, github } = await subject();
  const pair = started(await github.importIssue({ op: 'import', requestId: 'is1', remoteId: searchNode.id as string, destination: 'worktree', includeOutsiderCommentIds: [] }));
  writeFileSync(join(service.liveWorkspace(pair.sessionId as string).path, 'fix.txt'), 'fixed');
  finishReplies(conn);

  const { sliceId } = await service.handOff(pair.sessionId as string);
  const link = conn.prepare('SELECT kind, slice_id AS sliceId, record_path AS path FROM external_links').get() as { kind: string; sliceId: string; path: string };
  expect(link).toMatchObject({ kind: 'issue', sliceId });
  expect(conn.prepare('SELECT path FROM record_attachments WHERE slice_id = ?').all(sliceId)).toEqual([{ path: link.path }]);
  expect(readSliceDelivery(conn, sliceId)?.prFix).toBeNull();
});
