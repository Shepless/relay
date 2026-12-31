import { OwnersStore } from '@relay-v3/storage';
import { renameSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, test, vi } from 'vitest';
import { addSlice, runtimeRow, scriptedAdapters, sliceRow, testClock, testProject, testRunner, workflow } from '../pipeline/fixture';
import type { StepAdapter } from '../pipeline/runner';
import { commit, sh, tempRepo, testWorktrees } from './fixture';
import { carriedRefs, runGit, UNTESTED_REF } from './git';
import { MergeQueue } from './merge-queue';
import { guardBatch, MAX_MERGE_BATCH, publishBatch, recoverCarried, stackBatch } from './merge-batch';

let repo: ReturnType<typeof tempRepo>;
beforeEach(() => (repo = tempRepo()));
afterEach(() => {
  vi.restoreAllMocks();
  repo.cleanup();
});

const signal = new AbortController().signal;

/**
 * Slices s1, s2, … each with a build holding its commits (one per entry), all waiting at their merge step: s1 is the head,
 * its merge dispatch open, and the rest are queued behind it in order.
 */
async function queued(...slices: Record<string, string>[][]) {
  const conn = testProject();
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  let resume!: (adapter: StepAdapter) => void;
  const ready = new Promise<StepAdapter>(resolve => (resume = resolve));
  const merge: StepAdapter = { run: async context => (await ready).run(context) };
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge }, testClock());
  const builds: { sliceId: string; runId: string; path: string; branch: string }[] = [];
  for (const [index, commits] of slices.entries()) {
    const sliceId = `s${index + 1}`;
    addSlice(conn, sliceId);
    runner.start(sliceId, workflow('feature'));
    const runId = String(runtimeRow(conn, sliceId).run_id);
    const build = await worktrees.createBuild(runId, `relay/${sliceId}`);
    for (const files of commits) commit(build.path, files, sliceId);
    builds.push({ sliceId, runId, path: build.path, branch: `relay/${sliceId}` });
  }
  while (sliceRow(conn, 's1').step !== 'merge') await runner.advance('s1');
  const first = runner.advance('s1');
  for (const { sliceId } of builds.slice(1)) await runner.run(sliceId);
  const deps = { conn, worktrees };
  const lane = { branch: 'main', base: sh(repo.repo, 'rev-parse', 'main') };
  const run = (adapter: StepAdapter) => { resume(adapter); return first; };
  return { conn, deps, lane, builds, runner, run, stack: () => stackBatch(deps, lane, builds[0]!, signal, () => false, () => undefined) };
}

const tipOf = (branch: string): string => sh(repo.repo, 'rev-parse', branch);
const carried = (): string => sh(repo.repo, 'for-each-ref', 'refs/relay/carried');
const landedRow = (conn: ReturnType<typeof testProject>, sliceId: string) => conn.prepare(`SELECT s.landed_branch AS branch,
  s.landed_from AS "from", s.landed_to AS "to", s.landed_paths_json AS paths, w.state AS build
  FROM slices AS s JOIN pipeline_runtime AS p ON p.slice_id = s.id JOIN worktrees AS w ON w.run_id = p.run_id WHERE s.id = ?`).get(sliceId);

test('stacks up to four slices in queue order, keeping each range and moving no branch, even with rebase.updateRefs on', async () => {
  const { deps, lane, builds, stack } = await queued(
    [{ 'a.txt': 'a' }], [{ 'b.txt': 'b' }, { 'c.txt': 'c' }], [{ 'd.txt': 'd' }], [{ 'e.txt': 'e' }], [{ 'f.txt': 'f' }],
  );
  sh(repo.repo, 'config', 'rebase.updateRefs', 'true');
  commit(repo.repo, { 'moved.txt': 'm' }, 'main moved');
  sh(repo.repo, 'branch', 'marker', 'relay/s2~1');
  const before = sh(repo.repo, 'for-each-ref', 'refs/heads');

  const moved = { ...lane, base: tipOf('main') };
  const batch = await stackBatch(deps, moved, builds[0]!, signal, () => false, () => undefined);

  const members = batch!.members;
  expect(members.map((member) => member.sliceId)).toEqual(['s1', 's2', 's3', 's4']);
  expect(members).toHaveLength(MAX_MERGE_BATCH);
  expect(members.map((member) => member.from)).toEqual([moved.base, ...members.slice(0, -1).map((member) => member.to)]);
  expect(members.map((member) => member.paths)).toEqual([['a.txt'], ['b.txt', 'c.txt'], ['d.txt'], ['e.txt']]);
  expect(batch!.paths).toEqual(['a.txt', 'b.txt', 'c.txt', 'd.txt', 'e.txt']);
  expect(sh(builds[0]!.path, 'rev-parse', 'HEAD')).toBe(members.at(-1)!.to);
  expect(sh(repo.repo, 'for-each-ref', 'refs/heads')).toBe(before);
  expect(await stack()).not.toBeNull();
});

test('leaves out a conflicting or already-applied follower and lands the rest', async () => {
  const { stack } = await queued(
    [{ 'shared.txt': 'one\nONE\nthree\n' }], [{ 'shared.txt': 'one\nTWO\nthree\n' }], [{ 'shared.txt': 'one\nONE\nthree\n' }], [{ 'd.txt': 'd' }],
  );
  expect((await stack())!.members.map((member) => member.sliceId)).toEqual(['s1', 's4']);
});

test('leaves out followers that hold uncommitted or untested work, and never passes a held one or a pull request', async () => {
  const { conn, builds, stack } = await queued([{ 'a.txt': 'a' }], [{ 'd.txt': 'd' }]);
  const { path, runId, branch } = builds[1]!;
  writeFileSync(join(path, 'loose.txt'), 'uncommitted');
  expect(await stack()).toBeNull();
  expect(sh(builds[0]!.path, 'symbolic-ref', 'HEAD')).toBe('refs/heads/relay/s1');

  sh(path, 'clean', '-fdq');
  sh(repo.repo, 'update-ref', UNTESTED_REF(runId), branch);
  expect(await stack()).toBeNull();

  sh(repo.repo, 'update-ref', '-d', UNTESTED_REF(runId));
  expect((await stack())!.members.map((member) => member.sliceId)).toEqual(['s1', 's2']);
  sh(builds[0]!.path, 'checkout', '--quiet', 'relay/s1');

  conn.db.exec("UPDATE project_settings SET delivery_mode = 'milestone_branch'");
  expect((await stack())!.members.map((member) => member.sliceId)).toEqual(['s1', 's2']);
  sh(builds[0]!.path, 'checkout', '--quiet', 'relay/s1');
  conn.db.exec("UPDATE project_settings SET delivery_mode = 'pull_request'");
  expect(await stack()).toBeNull();
  conn.db.exec("UPDATE project_settings SET delivery_mode = 'direct'");
  conn.db.exec("UPDATE slices SET hold_code = 'owner_requested', hold_message = 'stop', hold_since = 1 WHERE id = 's2'");
  expect(await stack()).toBeNull();
});

test('a follower touching dependency files or setup-provided paths joins the batch, as any other', async () => {
  const { stack } = await queued([{ 'a.txt': 'a' }], [{ 'android/build.gradle': 'x' }], [{ 'package-lock.json': '{}' }], [{ 'config/local.json': '{}' }]);
  expect((await stack())!.members.map((member) => member.sliceId)).toEqual(['s1', 's2', 's3', 's4']);
});

test('a slice with an open acceptance check is never stacked behind a head, and never heads a batch', async () => {
  const { conn, builds, stack } = await queued([{ 'a.txt': 'a' }], [{ 'b.txt': 'b' }], [{ 'c.txt': 'c' }]);
  conn.db.exec("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof, met) VALUES ('s2', 'manual', 1, 'Owner verified', 'manual', 0)");
  // It ends the batch where it stands, so nothing queued behind it passes it either.
  expect(await stack()).toBeNull();
  conn.db.exec("UPDATE acceptance_checks SET met = 1 WHERE slice_id = 's2'");
  expect((await stack())!.members.map((member) => member.sliceId)).toEqual(['s1', 's2', 's3']);
  sh(builds[0]!.path, 'checkout', '--quiet', 'relay/s1');

  conn.db.exec("INSERT INTO acceptance_checks (slice_id, check_key, position, text, proof, met) VALUES ('s1', 'manual', 1, 'Owner verified', 'manual', 0)");
  expect(await stack()).toBeNull();
});

async function checked(conn: ReturnType<typeof testProject>, batch: NonNullable<Awaited<ReturnType<typeof stackBatch>>>) {
  const result = await guardBatch(conn, batch, signal);
  if (!result.passed) throw new Error(result.summary);
  return result.members;
}

test.each(['intermediate', 'final', 'oversized'])('batch-merge-guard splits on a breach in the %s member before commands and charges only a solo failure', async position => {
  const migration = 'migrations/001_init.sql';
  // A base-to-tip check would see only a new migration. The second member edits the first one's migration.
  const { conn, deps, builds, runner, run } = await queued(
    [{ [migration]: 'original' }], [], ...(position === 'intermediate' ? [[{ c: 'clean' }]] : []),
  );
  sh(builds[1]!.path, 'merge', '--ff-only', 'relay/s1');
  commit(builds[1]!.path, position === 'oversized' ? { 'large.txt': 'x'.repeat(3 * 1024 * 1024) } : { [migration]: 'edited' });
  conn.db.exec("INSERT INTO project_checks (position, command) VALUES (0, 'true')");
  const main = commit(repo.repo, { moved: 'ahead' });
  const retest = vi.fn(async () => ({ passed: true, summary: 'passed' }));
  await run(new MergeQueue({ ...deps, retest }));
  expect([tipOf('main'), carried(), sh(builds[0]!.path, 'branch', '--show-current')]).toEqual([main, '', 'relay/s1']);
  expect(retest).not.toHaveBeenCalled();
  for (const { sliceId } of builds) {
    expect(runtimeRow(conn, sliceId)).toMatchObject({ failure_count: 0, rebase_repairs: 0, merge_queue_seq: expect.any(Number) });
  }
  expect(await runner.run('s1')).toEqual({ status: 'done' });
  expect(sh(repo.repo, 'show', 'main:' + migration)).toBe('original');
  await runner.advance('s2');
  if (position === 'oversized') {
    expect(sliceRow(conn, 's2').hold).toMatchObject({
      code: 'check_did_not_run', detail: { lastError: expect.stringMatching(/^Guardrail inspection incomplete.*exceeds the check limit/) },
    });
    expect(runtimeRow(conn, 's2').rebase_repairs).toBe(0);
  } else {
    expect(runtimeRow(conn, 's2').rebase_repairs).toBe(1);
  }
  expect(retest).toHaveBeenCalledTimes(1);
});

test('publishes the stack in one move, refusing it when a member changed or another worktree has the branch checked out', async () => {
  const { conn, deps, lane, builds, stack } = await queued([{ 'a.txt': 'a' }], [{ 'b.txt': 'b' }]);
  const batch = (await stack())!;
  const owner = { id: 'shared', job: 'Shared', paths: ['shared.txt'], protectedPatterns: ['connect('], pureRoots: [] };
  const owners = new OwnersStore(conn);
  owners.saveApproved(0, lane.base, [owner], new Map([[owner.id, new Map([['connect(', 0]])]]));
  const path = join(builds[0]!.path, 'shared.txt');
  renameSync(path, path + '.missing');
  expect(await guardBatch(conn, batch, signal)).toMatchObject({
    passed: false, basis: { to: batch.members.at(-1)!.to }, findings: [{ rule: 'owner', path: 'shared.txt' }],
  });
  renameSync(path + '.missing', path);
  const members = await checked(conn, batch);
  const publish = () => publishBatch(deps, lane, members, signal);
  const extra = join(repo.root, 'extra');
  sh(repo.repo, 'worktree', 'add', '--quiet', '--force', extra, 'main');
  expect(await publish()).toEqual({ ok: false, stale: false, reason: expect.stringContaining('main is also checked out in') });
  sh(repo.repo, 'worktree', 'remove', extra);

  conn.db.exec("UPDATE slices SET hold_code = 'owner_requested', hold_message = 'stop', hold_since = 1 WHERE id = 's2'");
  expect(await publish()).toEqual({ ok: false, stale: true, reason: 'Slice s2 left the merge queue while the batch was checked' });
  conn.db.exec('UPDATE slices SET hold_code = NULL, hold_message = NULL, hold_since = NULL');
  const tip = tipOf('relay/s2');
  commit(builds[1]!.path, { 'late.txt': 'l' }, 'late');
  expect(await publish()).toEqual({ ok: false, stale: true, reason: 'relay/s2 changed while the batch was checked' });
  expect([tipOf('main'), carried()]).toEqual([lane.base, '']);
  sh(builds[1]!.path, 'reset', '--quiet', '--hard', tip);

  owners.saveApproved(1, lane.base, [], new Map());
  expect(await publish()).toMatchObject({ ok: false, stale: true });
  expect([tipOf('main'), carried()]).toEqual([lane.base, '']);
  const [first, second] = batch.members;
  expect(await publishBatch(deps, lane, await checked(conn, batch), signal)).toMatchObject({ ok: true, landed: [{ sliceId: 's1', paths: ['a.txt'] }, { sliceId: 's2', paths: ['b.txt'] }] });
  expect([tipOf('main'), sh(repo.repo, 'status', '--porcelain'), carried()]).toEqual([second!.to, '', '']);
  expect(landedRow(conn, 's1')).toEqual({ branch: 'main', from: lane.base, to: first!.to, paths: '["a.txt"]', build: 'merged' });
  expect(landedRow(conn, 's2')).toEqual({ branch: 'main', from: first!.to, to: second!.to, paths: '["b.txt"]', build: 'merged' });
});

test('recovers from a crash mid-stack and between keeping the refs and moving the branch, landing nothing', async () => {
  const { deps, lane, builds, stack } = await queued([{ 'a.txt': 'a' }], [{ 'b.txt': 'b' }]);
  // Died inside a conflicting rebase of the head's detached worktree.
  const other = commit(repo.repo, { 'a.txt': 'other' }, 'other');
  sh(repo.repo, 'reset', '--quiet', '--hard', lane.base);
  sh(builds[0]!.path, 'checkout', '--quiet', '--detach');
  await expect(runGit(builds[0]!.path, ['rebase', '--quiet', other])).rejects.toThrow();
  const batch = (await stack())!;
  expect(batch.members.map((member) => member.sliceId)).toEqual(['s1', 's2']);

  // The ref-only move fails after the carried refs are written, as dying there would leave it.
  sh(repo.repo, 'checkout', '--quiet', '--detach');
  writeFileSync(join(repo.repo, '.git', 'refs', 'heads', 'main.lock'), '');
  await expect(publishBatch(deps, lane, await checked(deps.conn, batch), signal)).rejects.toThrow('main.lock');
  expect(carried()).not.toBe('');
  for (const slice of builds) expect(await recoverCarried(deps, lane, slice)).toBeNull();
  expect([tipOf('main'), carried()]).toEqual([lane.base, '']);
});

test('recovers a moved branch the database never recorded, except for a slice rebuilt since', async () => {
  const { conn, deps, lane, builds, stack } = await queued([{ 'a.txt': 'a' }], [{ 'b.txt': 'b' }], [{ 'c.txt': 'c' }]);
  const members = await checked(conn, (await stack())!);
  vi.spyOn(conn, 'transaction').mockImplementationOnce(() => {
    throw new Error('engine died');
  });
  await expect(publishBatch(deps, lane, members, signal)).rejects.toThrow('engine died');
  const moved = { ...lane, base: tipOf('main') };
  expect(moved.base).toBe(members.at(-1)!.to);
  writeFileSync(join(builds[1]!.path, 'repair.txt'), 'edited, not committed');
  commit(builds[2]!.path, { 'repair.txt': 'r' }, 'rebuilt');

  expect(await recoverCarried(deps, moved, builds[0]!)).toEqual({ sliceId: 's1', from: lane.base, to: members[0]!.to, paths: ['a.txt'] });
  expect(landedRow(conn, 's1')).toMatchObject({ branch: 'main', to: members[0]!.to, build: 'merged' });
  for (const slice of builds.slice(1)) {
    expect(await recoverCarried(deps, moved, slice)).toBeNull();
    expect(landedRow(conn, slice.sliceId)).toMatchObject({ branch: null, build: 'ready' });
    expect(sh(repo.repo, 'for-each-ref', ...carriedRefs(slice.runId))).toBe('');
  }
});
