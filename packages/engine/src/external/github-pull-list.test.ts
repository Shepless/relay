import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { RunCommand } from '../git/github';
import { GithubPullList, type GithubPullListDeps } from './github-pull-list';

// The verbatim cli/cli capture the contract parses: its trunk is the main branch; #15453 is a fork's, #15422 a bot's branch
// inside the repository, and #15247 is the signed-in user's own, merging into another branch.
const REPLY = readFileSync(new URL('../../../contract/src/fixtures/github/repo-pulls.json', import.meta.url), 'utf8');
type HostAnswer = Awaited<ReturnType<GithubPullListDeps['pulls']>>;
type Owners = Extract<Awaited<ReturnType<GithubPullListDeps['pulls']>>, { op: 'observed' }>['owners'];

// The captured pull request is a fork's; a teammate's same-repository branch into main is what Own may adopt.
const detailReply = (pull: Record<string, unknown> = {}, permission = 'WRITE'): string => {
  const reply = JSON.parse(readFileSync(new URL('../../../contract/src/fixtures/github/pr-detail.json', import.meta.url), 'utf8')) as { data: { viewer?: unknown; repository: { pullRequest: Record<string, unknown> } } };
  reply.data.viewer = { login: 'me' };
  Object.assign(reply.data.repository, { viewerPermission: permission });
  Object.assign(reply.data.repository.pullRequest, { headRefName: 'fix-branch', baseRefName: 'main', isCrossRepository: false, authorAssociation: 'MEMBER', ...pull });
  return JSON.stringify(reply);
};

function subject(opts: { watching?: boolean; owners?: Owners; online?: boolean; main?: string; detail?: string; detailFails?: string; host?: HostAnswer } = {}) {
  const sent: unknown[] = [];
  // Like the host: Own's record is remembered, and observing claims the user's own unclaimed pull requests while watching.
  const owners: Owners[number][] = [...(opts.owners ?? [])];
  const commands: string[] = [];
  const run: RunCommand = (command, args) => {
    commands.push(command);
    if (command === 'git') return Promise.resolve({ ok: true, stdout: 'git@github.com:cli/cli.git\n' });
    if (opts.online === false) return Promise.resolve({ ok: false, reason: 'dial tcp: network is unreachable' });
    const detail = args.some((a) => a.includes('pullRequest(number'));
    if (detail && opts.detailFails) return Promise.resolve({ ok: false, reason: opts.detailFails });
    return Promise.resolve({ ok: true, stdout: detail ? opts.detail ?? detailReply() : REPLY });
  };
  const list = new GithubPullList({
    run, repoDir: '/repo', projectId: 'p1', mainBranch: () => opts.main ?? 'trunk', alertsOn: () => opts.watching ?? true,
    pulls: (input) => {
      sent.push(input);
      if (input.op === 'pull_status') return Promise.resolve(opts.host ?? { op: input.op, prNumber: input.prNumber, status: null });
      if (input.op === 'own') {
        const answer = opts.host ?? { op: 'owned' };
        if (answer.op === 'owned') owners.push({ projectId: 'p1', prNumber: input.pull.prNumber, linked: false, adopted: true });
        return Promise.resolve(answer);
      }
      if (opts.watching ?? true) for (const p of input.pulls) if (p.mine && !owners.some((o) => o.prNumber === p.prNumber)) owners.push({ projectId: 'p1', prNumber: p.prNumber, linked: false, adopted: false });
      return Promise.resolve({ op: 'observed', watching: opts.watching ?? true, owners });
    },
  });
  return { list, sent, commands };
}

const byNumber = (out: Awaited<ReturnType<GithubPullList['list']>>) => {
  if (out.op !== 'pulls') throw new Error(`expected pulls, got ${out.op}`);
  return new Map(out.rows.map((r) => [r.number, r]));
};

test('a page joins GitHub status with the host owners and the plain reason a pull request cannot be taken over', async () => {
  const { list, sent } = subject({ owners: [{ projectId: 'p1', prNumber: 15247, linked: false, adopted: false }, { projectId: 'p2', prNumber: 15422, linked: false, adopted: true }] });
  const out = await list.list({ op: 'pulls', limit: 100 });
  const rows = byNumber(out);
  expect(out).toMatchObject({ op: 'pulls', total: 75, alertsOn: true, next: 'Y3Vyc29yOnYyOpHOaU-2jA==' });
  expect(sent[0]).toMatchObject({ op: 'observe', repo: 'cli/cli', pulls: expect.arrayContaining([{ prNumber: 15247, title: expect.any(String), url: expect.any(String), branch: 'bagtoad/ff-02-core-package', mine: true }]) });
  // my own pull request keeps `authored` and says why a fix cannot go onto it
  expect(rows.get(15247)).toMatchObject({ ownership: 'authored', ownedBy: null, blocked: 'other_base', review: 'approved' });
  expect(rows.get(15247)?.blockedReason).toContain('other than the project');
  expect(rows.get(15453)).toMatchObject({ ownership: 'none', blocked: 'fork' });
  expect(rows.get(15422)).toMatchObject({ ownership: 'none', ownedBy: 'p2', blocked: 'owned_elsewhere' });
});

test('with alerts off a teammate\'s pull request cannot be owned and says how to turn alerts on, unless another project holds it', async () => {
  const rows = byNumber(await subject({ watching: false, owners: [{ projectId: 'p2', prNumber: 15422, linked: false, adopted: true }] }).list.list({ op: 'pulls' }));
  expect(rows.get(15422)).toMatchObject({ ownership: 'none', ownedBy: 'p2', blocked: 'owned_elsewhere' });
  expect(rows.get(15453)).toMatchObject({ ownership: 'none', blocked: 'fork' });
  const open = byNumber(await subject({ watching: false }).list.list({ op: 'pulls' }));
  expect(open.get(15422)).toMatchObject({ ownership: 'none', ownedBy: null, blocked: 'alerts_off' });
});

test('my own pull request already held by another project is refused as owned elsewhere', async () => {
  // Its base is this project's main branch here, so no safety rule stops it and only the other claim does.
  const rows = byNumber(await subject({ main: 'bagtoad/ff-01-os-primitives', owners: [{ projectId: 'p2', prNumber: 15247, linked: false, adopted: false }] }).list.list({ op: 'pulls' }));
  expect(rows.get(15247)).toMatchObject({ ownership: 'none', ownedBy: 'p2', blocked: 'owned_elsewhere' });
});

test('cache-only-pr-status reads the current origin offline while a live page reports failure', async () => {
  const request = { op: 'pull_status', prNumber: 15247 } as const;
  const host = { ...request, status: { repo: 'cli/cli', headSha: 'abc', stale: true, checks: 'SUCCESS', detail: null } } as const;
  const { list, sent, commands } = subject({ online: false, host });
  expect(await list.list(request)).toEqual(host);
  expect(commands).toEqual(['git']);
  expect(sent).toEqual([{ ...request, repo: 'cli/cli' }]);
  expect(await list.list({ op: 'pulls' })).toMatchObject({ op: 'fault', fault: { code: 'offline' } });
});

test('Own adopts a teammate\'s open pull request through the host, and asking again is harmless', async () => {
  const { list, sent } = subject({ main: 'main' });
  expect(await list.own(15247)).toEqual({ op: 'owned', prNumber: 15247, ownership: 'adopted' });
  expect(await list.own(15247)).toEqual({ op: 'owned', prNumber: 15247, ownership: 'adopted' });
  expect(sent.filter((s) => (s as { op: string }).op === 'own')).toEqual([{ op: 'own', repo: 'cli/cli', pull: expect.objectContaining({ prNumber: 15247, branch: 'fix-branch' }) }]);
});

test('Own keeps what this project already holds and never records the user\'s own pull request as adopted', async () => {
  const relay = subject({ main: 'main', owners: [{ projectId: 'p1', prNumber: 15247, linked: true, adopted: false }] });
  expect(await relay.list.own(15247)).toEqual({ op: 'owned', prNumber: 15247, ownership: 'relay' });
  expect(relay.sent).toEqual([expect.objectContaining({ op: 'observe' })]);
  // The host claims the user's own pull request while observing it, as the list would.
  const mine = subject({ main: 'main', detail: detailReply({ author: { login: 'me' } }) });
  expect(await mine.list.own(15247)).toEqual({ op: 'owned', prNumber: 15247, ownership: 'authored' });
  expect(mine.sent).toEqual([expect.objectContaining({ op: 'observe', pulls: [expect.objectContaining({ prNumber: 15247, mine: true })] })]);
});

test('Own refuses what a fix would be refused, with the plain reason, before asking the host', async () => {
  const fork = subject({ main: 'main', detail: detailReply({ isCrossRepository: true }) });
  expect(await fork.list.own(15247)).toMatchObject({ op: 'fault', fault: { code: 'unsupported', message: expect.stringContaining('fork') } });
  expect(await subject({ main: 'main', detail: detailReply({}, 'READ') }).list.own(15247)).toMatchObject({ fault: { message: expect.stringContaining('cannot push') } });
  expect(await subject({ main: 'main', detail: detailReply({ headRefName: 'main' }) }).list.own(15247)).toMatchObject({ fault: { message: expect.stringContaining('main branch') } });
  expect(await subject({ main: 'trunk' }).list.own(15247)).toMatchObject({ fault: { message: expect.stringContaining('other than the project') } });
  expect(fork.sent).toEqual([]);
});

test('Own answers not found for a closed pull request and relays the host\'s refusals', async () => {
  expect(await subject({ main: 'main', detail: detailReply({ state: 'MERGED' }) }).list.own(15247)).toMatchObject({ fault: { code: 'not_found' } });
  // Verbatim `gh api graphql` stderr for a missing number (it exits 1), and the same answer read as a body.
  expect(await subject({ detailFails: 'gh: Could not resolve to a PullRequest with the number of 999999.' }).list.own(999999)).toMatchObject({ fault: { code: 'not_found' } });
  expect(await subject({ detail: JSON.stringify({ data: { repository: { pullRequest: null } }, errors: [{ type: 'NOT_FOUND', message: 'Could not resolve to a PullRequest with the number of 999999.' }] }) }).list.own(999999)).toMatchObject({ fault: { code: 'not_found' } });
  expect(await subject({ main: 'main', host: { op: 'refused', block: 'alerts_off' } }).list.own(15247)).toMatchObject({ fault: { code: 'unsupported', message: expect.stringContaining('alerts') } });
  expect(await subject({ main: 'main', host: { op: 'refused', block: 'owned_elsewhere' } }).list.own(15247)).toMatchObject({ fault: { message: expect.stringContaining('Another project') } });
});
