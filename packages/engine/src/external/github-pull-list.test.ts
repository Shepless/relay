import { readFileSync } from 'node:fs';
import { expect, test } from 'vitest';
import type { RunCommand } from '../git/github';
import { GithubPullList, type GithubPullListDeps } from './github-pull-list';

// The verbatim cli/cli capture the contract parses: its trunk is the main branch; #15453 is a fork's, #15422 a bot's branch
// inside the repository, and #15247 is the signed-in user's own, merging into another branch.
const REPLY = readFileSync(new URL('../../../contract/src/fixtures/github/repo-pulls.json', import.meta.url), 'utf8');
type Owners = Extract<Awaited<ReturnType<GithubPullListDeps['pulls']>>, { op: 'observed' }>['owners'];

function subject(opts: { watching?: boolean; owners?: Owners; online?: boolean; main?: string } = {}) {
  const sent: unknown[] = [];
  const run: RunCommand = (command) => Promise.resolve(command === 'git'
    ? { ok: true, stdout: 'git@github.com:cli/cli.git\n' }
    : opts.online === false ? { ok: false, reason: 'dial tcp: network is unreachable' } : { ok: true, stdout: REPLY });
  const list = new GithubPullList({
    run, repoDir: '/repo', projectId: 'p1', mainBranch: () => opts.main ?? 'trunk', alertsOn: () => opts.watching ?? true,
    pulls: (input) => {
      sent.push(input);
      return Promise.resolve({ op: 'observed', watching: opts.watching ?? true, owners: opts.owners ?? [] });
    },
  });
  return { list, sent };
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

test('a failed GitHub call is an answer, not a throw', async () => {
  expect(await subject({ online: false }).list.list({ op: 'pulls' })).toMatchObject({ op: 'fault', fault: { code: 'offline' } });
});
