import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { expect, test, vi } from 'vitest';
import { addOrigin, colleaguePush, commit, sh, tempRepo } from '../_helpers/git';
import { commandRunner, enableAutoMerge, listPullRequestsForSync, probeGitHub, pushBranch, pushLeaseFor, repoOf, runCommand, upsertPullRequest, type RunCommand } from '../../src/git/github';

type Call = { command: string; args: readonly string[]; input: string | undefined };
type Reply = { ok: true; stdout: string } | { ok: false; reason: string };

/** A `RunCommand` that answers each call from `replies` in order and records what it was asked. */
function fake(...replies: Reply[]): { run: RunCommand; calls: Call[] } {
  const calls: Call[] = [];
  const queue = [...replies];
  const run: RunCommand = async (command, args, _cwd, input) => {
    calls.push({ command, args, input });
    const reply = queue.shift();
    if (!reply) throw new Error(`unexpected call: ${command} ${args.join(' ')}`);
    return reply;
  };
  return { run, calls };
}
const out = (stdout: string): Reply => ({ ok: true, stdout });
const err = (reason: string): Reply => ({ ok: false, reason });
const ORIGIN = out('git@github.com:octo/widgets.git\n');

test('the open-PR probe still lists open pull requests', async () => {
  const { run } = fake(ORIGIN, out('Logged in to github.com account octo\n'), out('[{"number":7,"title":"Add x","url":"https://github.com/octo/widgets/pull/7"}]'));
  expect(await probeGitHub('/r', run)).toEqual({ canOpen: true, reason: null, open: [{ number: 7, title: 'Add x', url: 'https://github.com/octo/widgets/pull/7' }] });
});

test('the open-PR probe lists as many as asked for', async () => {
  const { run, calls } = fake(ORIGIN, out('Logged in to github.com account octo\n'), out('[]'));
  await probeGitHub('/r', run, 100);
  expect(calls[2]?.args.slice(-2)).toEqual(['--limit', '100']);
});

test('repoOf reads owner/repo and auto-merge permission; a non-GitHub origin is refused', async () => {
  const { run, calls } = fake(ORIGIN, out('{"autoMergeAllowed":true,"nameWithOwner":"octo/widgets"}\n'));
  expect(await repoOf('/r', run)).toEqual({ ok: true, value: { repo: 'octo/widgets', autoMergeAllowed: true } });
  expect(calls[1]).toMatchObject({ command: 'gh', args: ['repo', 'view', '--json', 'nameWithOwner,autoMergeAllowed'] });
  expect(await repoOf('/r', fake(out('https://gitlab.com/o/r.git')).run)).toEqual({ ok: false, reason: 'The repository has no GitHub remote named origin' });
});

test('pushBranch creates a branch, moves it only from the commit expected, and never over someone else’s', async () => {
  const { root, repo, cleanup } = tempRepo();
  try {
    const origin = addOrigin(root, repo);
    const at = (): string => sh(origin, 'rev-parse', 'topic');
    const push = (tip: string, lease: Parameters<typeof pushBranch>[4]) => pushBranch(repo, runCommand, 'topic', tip, lease);
    const refusal = { ok: false, reason: expect.stringContaining('topic on origin is at') as string };
    const base = sh(repo, 'rev-parse', 'main');
    sh(repo, 'checkout', '--quiet', '-b', 'work');
    const first = commit(repo, { 'a.txt': 'a' });
    sh(repo, 'commit', '--quiet', '--amend', '-m', 'rebuilt');
    const rebuilt = sh(repo, 'rev-parse', 'HEAD');

    expect(await push(first, 'create')).toEqual({ ok: true, value: null });
    expect(await push(rebuilt, 'create')).toEqual(refusal);
    expect(await push(rebuilt, 'fast-forward')).toEqual(refusal);
    expect(await push(rebuilt, { expect: first })).toEqual({ ok: true, value: null });
    expect(at()).toBe(rebuilt);

    const theirs = colleaguePush(root, repo, origin, 'topic');
    expect(await push(first, { expect: rebuilt })).toEqual(refusal);
    expect(at()).toBe(theirs);

    // Deleted on origin, as GitHub does after a merge: nothing to overwrite, so it is created again.
    sh(origin, 'update-ref', '-d', 'refs/heads/topic');
    expect(await push(first, { expect: rebuilt })).toEqual({ ok: true, value: null });
    expect([at(), sh(origin, 'rev-parse', 'main')]).toEqual([first, base]);
  } finally {
    cleanup();
  }
});

test('pushBranch reports a failure that is not a moved branch in git’s own words; an unrecorded pull request is never forced', async () => {
  const { run } = fake(err('remote: permission denied'), out('abc123\trefs/heads/topic\n'));
  expect(await pushBranch('/r', run, 'topic', 'def456', { expect: 'abc123' })).toEqual({ ok: false, reason: 'remote: permission denied' });
  expect([pushLeaseFor('abc', 1), pushLeaseFor(null, 1), pushLeaseFor(null, null)]).toEqual([{ expect: 'abc' }, 'fast-forward', 'create']);
});

test('upsertPullRequest creates a pull request with its body on stdin and reads the number from the printed URL', async () => {
  const { run, calls } = fake(out('[]\n'), out('\nhttps://github.com/octo/widgets/pull/42\n'));
  const body = 'Body with `ticks` and $(not run) "quotes"';
  expect(await upsertPullRequest('/r', run, { head: 'relay/slice-ab12cd34', base: 'main', title: 'Add x', body })).toEqual({ ok: true, value: { number: 42, url: 'https://github.com/octo/widgets/pull/42' } });
  expect(calls[1]).toEqual({ command: 'gh', args: ['pr', 'create', '--head', 'relay/slice-ab12cd34', '--base', 'main', '--title', 'Add x', '--body-file', '-'], input: body });
});

test('upsertPullRequest edits the open pull request from the same branch', async () => {
  const { run, calls } = fake(out('[{"isCrossRepository":false,"number":42,"url":"https://github.com/octo/widgets/pull/42"}]'), out('https://github.com/octo/widgets/pull/42\n'));
  expect(await upsertPullRequest('/r', run, { head: 'b', base: 'main', title: 'T', body: 'new body' })).toEqual({ ok: true, value: { number: 42, url: 'https://github.com/octo/widgets/pull/42' } });
  expect(calls[0]!.args).toEqual(['pr', 'list', '--head', 'b', '--base', 'main', '--state', 'open', '--author', '@me', '--json', 'number,url,isCrossRepository']);
  expect(calls[1]).toEqual({ command: 'gh', args: ['pr', 'edit', '42', '--title', 'T', '--body-file', '-'], input: 'new body' });
});

test('upsertPullRequest ignores a same-named fork pull request and opens its own', async () => {
  const { run, calls } = fake(out('[{"isCrossRepository":true,"number":7,"url":"https://github.com/octo/widgets/pull/7"}]'), out('https://github.com/octo/widgets/pull/43\n'));
  expect(await upsertPullRequest('/r', run, { head: 'b', base: 'main', title: 'T', body: '' })).toEqual({ ok: true, value: { number: 43, url: 'https://github.com/octo/widgets/pull/43' } });
  expect(calls.map((c) => c.args[1])).toEqual(['list', 'create']);
});

test('upsertPullRequest refuses an open-PR listing it cannot read instead of creating a duplicate', async () => {
  const { run, calls } = fake(out('not json'));
  expect(await upsertPullRequest('/r', run, { head: 'b', base: 'main', title: 'T', body: '' })).toEqual({ ok: false, reason: 'The GitHub CLI listed open pull requests in a form Relay cannot read' });
  expect(calls).toHaveLength(1);
});

test('upsertPullRequest reports a create that fails or prints no URL', async () => {
  expect(await upsertPullRequest('/r', fake(out('[]'), err('GraphQL: No commits between main and b')).run, { head: 'b', base: 'main', title: 'T', body: '' })).toEqual({ ok: false, reason: 'GraphQL: No commits between main and b' });
  expect((await upsertPullRequest('/r', fake(out('[]'), out('')).run, { head: 'b', base: 'main', title: 'T', body: '' })).ok).toBe(false);
});

test('enableAutoMerge: auto, repository auto-merge off, and nothing left to wait for', async () => {
  const on = fake(out('✓ Pull request octo/widgets#42 will be automatically merged via squash when all requirements are met\n'));
  expect(await enableAutoMerge('/r', on.run, 42)).toEqual({ ok: true, value: { kind: 'auto' } });
  expect(on.calls[0]!.args).toEqual(['pr', 'merge', '42', '--auto', '--squash', '--delete-branch']);

  const off = 'GraphQL: Pull request Auto merge is not allowed for this repository (enablePullRequestAutoMerge)';
  expect(await enableAutoMerge('/r', fake(err(off)).run, 42)).toEqual({ ok: true, value: { kind: 'unavailable', reason: off } });

  const clean = fake(err('GraphQL: Pull request is in clean status (enablePullRequestAutoMerge)'), out('✓ Squashed and merged pull request octo/widgets#42\n'));
  expect(await enableAutoMerge('/r', clean.run, 42)).toEqual({ ok: true, value: { kind: 'merged' } });
  expect(clean.calls[1]!.args).toEqual(['pr', 'merge', '42', '--squash', '--delete-branch']);

  expect(await enableAutoMerge('/r', fake(err('HTTP 502')).run, 42)).toEqual({ ok: false, reason: 'HTTP 502' });
});

test('listPullRequestsForSync maps states and refuses output it cannot read', async () => {
  const json = '[{"baseRefName":"main","headRefName":"relay/slice-ab12cd34","headRefOid":"9f8e7d","mergeCommit":{"oid":"0a1b2c"},"number":42,"state":"MERGED","url":"https://github.com/octo/widgets/pull/42"},{"baseRefName":"main","headRefName":"feature","headRefOid":"6c5b4a","mergeCommit":null,"number":43,"state":"OPEN","url":"https://github.com/octo/widgets/pull/43"}]';
  const { run, calls } = fake(out(json));
  expect(await listPullRequestsForSync('/r', run, [42])).toEqual({
    ok: true,
    value: { unresolved: [], pulls: [
      { number: 42, url: 'https://github.com/octo/widgets/pull/42', head: 'relay/slice-ab12cd34', base: 'main', state: 'merged', mergeCommit: '0a1b2c', headCommit: '9f8e7d' },
      { number: 43, url: 'https://github.com/octo/widgets/pull/43', head: 'feature', base: 'main', state: 'open', mergeCommit: null, headCommit: '6c5b4a' },
    ] },
  });
  expect(calls[0]!.args.slice(0, 4)).toEqual(['pr', 'list', '--state', 'all']);
  expect((await listPullRequestsForSync('/r', fake(out('not json')).run, [])).ok).toBe(false);
  expect((await listPullRequestsForSync('/r', fake(out('[{"number":1,"state":"DRAFT"}]')).run, [])).ok).toBe(false);
});

test('listPullRequestsForSync reads tracked pull requests older than the list by number, and reports the ones it cannot', async () => {
  const view = '{"baseRefName":"main","headRefName":"old","headRefOid":"9f8e7d","mergeCommit":null,"number":3,"state":"CLOSED","url":"https://github.com/octo/widgets/pull/3"}';
  const missing = 'GraphQL: Could not resolve to a PullRequest with the number of 4. (repository.pullRequest)';
  const { run, calls } = fake(out('[]'), out(view), err(missing), out('not json'));
  expect(await listPullRequestsForSync('/r', run, [3, 4, 3, 5])).toEqual({
    ok: true,
    value: {
      pulls: [{ number: 3, url: 'https://github.com/octo/widgets/pull/3', head: 'old', base: 'main', state: 'closed', mergeCommit: null, headCommit: '9f8e7d' }],
      unresolved: [{ number: 4, reason: missing }, { number: 5, reason: 'The GitHub CLI described the pull request in a form Relay cannot read' }],
    },
  });
  expect(calls.slice(1).map((call) => call.args.slice(0, 3))).toEqual([['pr', 'view', '3'], ['pr', 'view', '4'], ['pr', 'view', '5']]);
});

test('gh and git push are stopped for silence, never for being slow or printing a lot', async ({ onTestFinished }) => {
  const bin = mkdtempSync(join(tmpdir(), 'fake-bin-'));
  onTestFinished(() => {
    vi.unstubAllEnvs();
    rmSync(bin, { recursive: true, force: true });
  });
  const script = `#!/bin/sh
case "$*" in
  *big*) head -c 3000000 /dev/zero | tr '\\0' x ;;
  *slow*) for i in 1 2 3 4 5 6; do echo $i; sleep 0.15; done ;;
  *) exec sleep 30 ;;
esac
`;
  for (const name of ['gh', 'git']) writeFileSync(join(bin, name), script, { mode: 0o755 });
  vi.stubEnv('PATH', `${bin}:${process.env['PATH']}`);
  const run = commandRunner({ idleMs: 600, ceilingMs: 30_000 });

  const big = await run('gh', ['big'], bin);
  expect(big.ok && big.stdout.length).toBe(3_000_000);
  expect(await run('gh', ['slow'], bin)).toEqual({ ok: true, stdout: '1\n2\n3\n4\n5\n6\n' });
  expect(await run('git', ['push', 'slow'], bin)).toMatchObject({ ok: true });
  expect(await run('gh', ['hang'], bin)).toEqual({ ok: false, reason: 'gh hang was stopped: no progress for 0.6 seconds' });
  expect(await run('git', ['fetch', 'hang'], bin)).toEqual({ ok: false, reason: expect.stringContaining('was stopped: no progress') });
});
