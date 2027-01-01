import { mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ciFingerprint, parsePrDetailResponse, type RpcOutput } from '@relay-v3/contract';
import { ExternalLinksStore, linkForRequest } from '@relay-v3/storage';
import { expect, onTestFinished, test } from 'vitest';
import { resolveBranchContext } from '../git/branch-name';
import { addOrigin, sh, tempRepo, testWorktrees } from '../git/fixture';
import { runCommand, type RunCommand } from '../git/github';
import { fetchRemoteBranch, MergeQueue } from '../git/merge-queue';
import { PipelineCoordinator, type CoordinatorOptions } from '../pipeline/coordinator';
import { readSliceDelivery } from '../pipeline/delivery-target';
import { scriptedAdapters, sliceRow, testProject, workflow } from '../pipeline/fixture';
import { subscription } from '../routing/fixture';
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
  // The captured pull request is a fork's; this one is a teammate's own-repository branch into main, which a fix may be pushed to.
  Object.assign(reply.data.repository, { viewerPermission: 'WRITE' });
  Object.assign(reply.data.repository.pullRequest, { headRefName: 'fix-branch', baseRefName: 'main', isCrossRepository: false, authorAssociation: 'MEMBER' });
  return reply;
})();
const searchNode = (fixture('issue-search') as { data: { search: { nodes: Record<string, unknown>[] } } }).data.search.nodes[2]!;
const ISSUE_REPLY = { data: { node: { ...searchNode, authorAssociation: 'MEMBER', body: 'Shows the wrong branch.', comments: { totalCount: 0, nodes: [] } } } };

const PR_VIEW = { number: 15247, url: 'https://github.com/cli/cli/pull/15247', state: 'OPEN', headRefName: 'fix-branch', baseRefName: 'main', mergeCommit: null, headRefOid: 'abc' };

async function subject() {
  const repo = tempRepo();
  const records = mkdtempSync(join(tmpdir(), 'github-pairing-'));
  onTestFinished(() => {
    repo.cleanup();
    rmSync(records, { recursive: true, force: true });
  });
  const conn = testProject(join(records, 'project.db'));
  onTestFinished(() => conn.db.close());
  const network = { online: true };
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  // The pull request's head: a commit one step past main, on origin's `fix-branch`.
  const origin = addOrigin(repo.root, repo.repo);
  const prHead = sh(repo.repo, 'commit-tree', 'HEAD^{tree}', '-p', 'HEAD', '-m', 'pr head');
  sh(repo.repo, 'push', '--quiet', 'origin', `${prHead}:refs/heads/fix-branch`);
  // Real git (so pushes reach the bare origin) under a GitHub remote URL; `gh` answers from the captures, and every call is kept.
  const calls: string[] = [];
  const run: RunCommand = (command, args, cwd, input) => {
    const line = args.join(' ');
    calls.push(`${command} ${line}`);
    if (command === 'git') return line === 'remote get-url origin' ? Promise.resolve({ ok: true, stdout: 'git@github.com:cli/cli.git\n' }) : runCommand(command, args, cwd, input);
    if (line.startsWith('pr view 15247')) return Promise.resolve({ ok: true, stdout: JSON.stringify(PR_VIEW) });
    if (!network.online) return Promise.resolve({ ok: false, reason: 'dial tcp: network is unreachable' });
    if (args[0] !== 'api') return Promise.resolve({ ok: false, reason: `unexpected gh ${line}` });
    const query = args.find((a) => a.startsWith('query=')) ?? '';
    return Promise.resolve({ ok: true, stdout: JSON.stringify(query.includes('pullRequest(number') ? PR_REPLY : ISSUE_REPLY) });
  };
  const fetchBranch = (branch: string) => fetchRemoteBranch(worktrees, run, branch);
  const queue = new MergeQueue({ conn, worktrees, run, retest: () => Promise.resolve({ passed: true, summary: 'passed' }) });
  const pipeline = new PipelineCoordinator({
    conn, worktrees, now: () => 5, mergeQueue: queue, steps: { ...scriptedAdapters().adapters, merge: queue }, settled: async () => undefined,
    // A signed-in model for the repair step the hand-off keeps, so the handed-off slice starts and runs to its merge.
    snapshots: () => ({
      workflows: { workflows: [workflow('feature')], catalog: [{ runner: 'claude', model: 'opus', available: true }] }, quota: { subscriptions: [subscription('claude', 0)] },
    }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  onTestFinished(() => pipeline.close());
  const service = new WorktreeSessionService(conn, worktrees, pipeline, async () => undefined);
  const github = new GithubActions({
    conn, recordsDir: join(records, 'records'), repoDir: repo.repo, now: () => 5, run, starter: new WorkStarter(conn, pipeline, () => null, () => 5, service),
    chats: new ChatWrites(conn, new ChatQueue(conn, {} as never, () => 5), () => 5), kick: () => undefined, fetchBranch,
    projectId: 'p1', mainBranch: () => 'main',
    pulls: () => Promise.resolve({ op: 'observed', watching: true, owners: [{ projectId: 'p1', prNumber: 15247, linked: false, adopted: true }] }),
  });
  return { conn, service, github, prHead, origin, calls, network, records };
}

async function completed(conn: ReturnType<typeof testProject>, sliceId: string): Promise<void> {
  const done = () => sliceRow(conn, sliceId).state === 'completed';
  if (done()) return;
  await new Promise<void>((resolve) => {
    const stop = conn.onChange(({ table, entityId }) => {
      if (table === 'slices' && entityId === sliceId && done()) {
        stop();
        resolve();
      }
    });
  });
}

// The agent's first reply, queued with the brief, has been given by the time the owner hands off.
const finishReplies = (conn: Awaited<ReturnType<typeof subject>>['conn']): void => void conn.db.exec("UPDATE turns SET state = 'done'");

const started = (out: unknown) => (out as Extract<RpcOutput<'external.react'>, { op: 'started' }>).started;

test('a pull-request alert paired on the pull request\'s head hands off as a fix that lands on that same open pull request', async () => {
  const { conn, service, github, prHead, origin, calls } = await subject();
  const fingerprint = ciFingerprint((parsePrDetailResponse(PR_DETAIL) as { ok: true; value: Parameters<typeof ciFingerprint>[0] }).value) as string;
  const pair = started(await github.reactToPullAlert({ requestId: 'pr1', prNumber: 15247, alertKind: 'github_ci', fingerprint, action: 'worktree', includeOutsiderCommentIds: [] }));
  const workspace = service.liveWorkspace(pair.sessionId as string);
  expect(sh(workspace.path, 'rev-parse', 'HEAD')).toBe(prHead);
  writeFileSync(join(workspace.path, 'fix.txt'), 'fixed');
  finishReplies(conn);

  const { sliceId } = await service.handOff(pair.sessionId as string);
  expect(github.unlink(pair.linkId)).toMatchObject({ op: 'fault', fault: { code: 'unsupported' } });
  expect(linkForRequest(conn, 'pr1')).toMatchObject({ sessionId: null, sliceId });
  // The delivery rule merge-queue reads: push onto the pull request's own branch, never a new pull request of its own.
  expect(readSliceDelivery(conn, sliceId)?.prFix).toMatchObject({ number: 15247, branch: 'fix-branch' });
  expect(conn.prepare('SELECT path FROM record_attachments WHERE slice_id = ?').all(sliceId)).toEqual([{ path: expect.stringMatching(/^reports\/external_.*\.md$/) }]);

  await completed(conn, sliceId);
  const tip = sh(origin, 'rev-parse', 'fix-branch');
  expect(tip).not.toBe(prHead);
  expect(sh(origin, 'rev-parse', `${tip}~1`)).toBe(prHead);
  expect(sh(origin, 'show', `${tip}:fix.txt`)).toBe('fixed');
  expect(calls.filter((call) => call.startsWith('git push'))).toEqual([`git push --porcelain origin ${tip}:refs/heads/fix-branch`]);
  expect(calls.some((call) => call.includes('--force') || call.startsWith('gh pr create'))).toBe(false);
  expect(conn.prepare('SELECT pr_number AS number, pr_state AS state, pr_pushed_sha AS pushed FROM slices WHERE id = ?').get(sliceId)).toEqual({ number: 15247, state: 'open', pushed: tip });
});

test('an issue paired in a workspace attaches its saved snapshot and keeps its link on the handed-off slice', async () => {
  const { conn, service, github, network, records } = await subject();
  const pair = started(await github.importIssue({ op: 'import', requestId: 'is1', remoteId: searchNode.id as string, destination: 'worktree', includeOutsiderCommentIds: [] }));
  expect(resolveBranchContext(conn, { sessionId: pair.sessionId as string }).ticketKey).toBe('gh-10881');
  const links = new ExternalLinksStore(conn, () => 5);
  const issue = links.get(pair.linkId)!;
  // Another reference to this issue has no execution owner and must stay put.
  links.insert({ ...issue, id: 'context', recordPath: null, metaJson: '{}' });
  writeFileSync(join(service.liveWorkspace(pair.sessionId as string).path, 'fix.txt'), 'fixed');
  finishReplies(conn);

  const { sliceId } = await service.handOff(pair.sessionId as string);
  expect(links.bySlice(sliceId)).toMatchObject([{ id: pair.linkId, recordPath: issue.recordPath }]);
  expect(conn.prepare('SELECT path FROM record_attachments WHERE slice_id = ?').all(sliceId)).toEqual([{ path: issue.recordPath }]);
  expect(readSliceDelivery(conn, sliceId)?.prFix).toBeNull();
  await completed(conn, sliceId);
  network.online = false;
  expect(await github.inspect(issue.remoteId)).toMatchObject({
    op: 'inspect', body: readFileSync(join(records, 'records', issue.recordPath!), 'utf8'), link: { linkId: pair.linkId, sliceId },
  });
  expect(github.unlink(pair.linkId)).toEqual({ op: 'unlinked', ok: true });
  expect(linkForRequest(conn, 'is1')).toMatchObject({ sessionId: null, sliceId });
});
