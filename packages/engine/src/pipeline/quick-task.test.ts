import type { RpcInput, Workflow } from '@relay-v3/contract';
import { openProjectDatabase } from '@relay-v3/storage';
import { expect, test } from 'vitest';
import type { Snapshots } from '../views/session';
import { PipelineCoordinator, type CoordinatorOptions } from './coordinator';
import { commit, tempRepo, testWorktrees } from '../git/fixture';
import { MergeQueue } from '../git/merge-queue';
import { idleMergeQueue, runtimeRow, scriptedAdapters, sliceRow, testRunner, workflow } from './fixture';
import { buildSliceTask } from './slice-prompt';

type Quick = Omit<Extract<RpcInput<'pipeline.build'>, { target: 'quick' }>, 'target'>;

/** A coordinator the host has sent no quota yet, so what is queued stays queued and no step runs. */
function engine(quick: Workflow = workflow('quick')) {
  const conn = openProjectDatabase(':memory:', () => 1);
  const pipeline = new PipelineCoordinator({
    conn, mergeQueue: idleMergeQueue(),
    snapshots: () => ({ workflows: { workflows: [quick], catalog: [] } }) as unknown as Snapshots,
  } as unknown as CoordinatorOptions);
  const start = (input: Quick) => pipeline.handlers['pipeline.build']({ target: 'quick', ...input });
  const all = (sql: string) => conn.prepare(sql).all() as Record<string, unknown>[];
  return { conn, start, all, pipeline };
}

test('merge-queue-mandatory-guard: retrying a quick request queues it once and guardrails still apply without commands', async ({ onTestFinished }) => {
  const { start, all, conn, pipeline } = engine();
  const input = { intent: ' **Fix** the typo in the header\n\nIt says "Recieve". ', fileHints: ['src/header.ts'], requestKey: 'typo-1' };
  const first = await start(input);
  expect(first.notice).toMatch(/no check command.*safeguards still run/);
  expect(await start(input)).toEqual(first);
  expect(all('SELECT id, milestone_id, title, state, workflow_slug, slice_kind, spec_markdown FROM slices')).toEqual([{
    id: first.queued[0], milestone_id: null, title: 'Fix the typo in the header', state: 'queued', workflow_slug: 'quick', slice_kind: 'bugfix',
    spec_markdown: input.intent.trim(),
  }]);
  expect(all('SELECT * FROM acceptance_checks')).toEqual([]);
  expect(all("SELECT data_json ->> '$.notice' AS notice FROM pipeline_events WHERE kind = 'queued'")).toEqual([{ notice: first.notice }]);
  await expect(start({ ...input, intent: 'Something else' })).rejects.toThrow('already used');
  const task = await buildSliceTask(conn, undefined, { id: first.queued[0] as string, title: 'T', plan: input.intent }, 'none', 'Build it');
  expect(task).toContain('Files named with this task (start there):\n- src/header.ts');

  const repo = tempRepo();
  onTestFinished(repo.cleanup);
  onTestFinished(() => conn.db.close());
  const file = 'migrations/001_init.sql';
  commit(repo.repo, { [file]: 'original' });
  const worktrees = testWorktrees(conn, repo.root, repo.repo);
  const merge = new MergeQueue({ conn, worktrees, retest: () => { throw new Error('No commands configured'); } });
  const runner = testRunner(conn, { ...scriptedAdapters().adapters, merge });
  const id = first.queued[0]!;
  runner.start(id, workflow('quick'));
  const build = await worktrees.createBuild(String(runtimeRow(conn, id).run_id), 'quick/header');
  commit(build.path, { [file]: 'changed' });
  expect(await runner.run(id)).toEqual({ status: 'held' });
  expect(sliceRow(conn, id).hold).toMatchObject({ code: 'escalation_exhausted', detail: { repeatedClass: { lane: 'check' } } });
  expect(runtimeRow(conn, id).check_repairs).toBe(2);
  expect(all("SELECT last_error, findings_json FROM step_dispatches WHERE step_name = 'merge' ORDER BY rowid LIMIT 1"))
    .toEqual([{ last_error: expect.stringContaining(file), findings_json: '["migration"]' }]);

  await pipeline.handlers['pipeline.retry']({ target: 'slice', sliceId: id });
  expect(sliceRow(conn, id)).toMatchObject({ step: 'merge', hold: null });
  expect(runtimeRow(conn, id)).toMatchObject({ check_repairs: 0, settled_check_json: '[]', run_id: build.runId });
  commit(build.path, { [file]: 'original', 'header.txt': 'Receive' });
  expect(await runner.run(id)).toEqual({ status: 'done' });
});

test.each([
  ['## Fix **the** `header`', undefined, 'Fix the header'],
  ['- Fix it\n\nmore', '   ', 'Fix it'],
  ['Fix it', ' **Correct** the header spelling ', 'Correct the header spelling'],
  ['Fix it', 'word '.repeat(20), `${'word '.repeat(14).trim()}…`],
])('titles %j with title %j as %j', async (intent, title, expected) => {
  const { start, all } = engine();
  await start({ intent, ...(title === undefined ? {} : { title }) });
  expect(all('SELECT title FROM slices')).toEqual([{ title: expected }]);
});

test('a task that cannot be queued is not left behind', async () => {
  const { start, all, conn } = engine();
  // The queued event is written after the task is inserted: its failure takes the task with it.
  conn.db.exec("CREATE TRIGGER no_queue BEFORE INSERT ON pipeline_events BEGIN SELECT RAISE(ABORT, 'queue failed'); END");
  await expect(start({ intent: 'Fix it' })).rejects.toThrow('queue failed');
  expect(all('SELECT id FROM slices')).toEqual([]);
});

test.each([
  [{ intent: '   ' }, 'needs an intent'],
  [{ intent: 'é'.repeat(751) }, 'at most 1500 bytes'],
  [{ intent: 'x', fileHints: ['src/../../secret'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['/etc/passwd'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['C:\\temp\\a'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['\\\\host\\share'] }, 'relative path'],
  [{ intent: 'x', fileHints: ['a\u0000b'] }, 'relative path'],
  [{ intent: 'x', fileHints: Array.from({ length: 13 }, () => 'a') }, 'at most 12 files'],
  [{ intent: 'x', fileHints: ['a'.repeat(1_025)] }, 'at most 1024 bytes'],
] as [Quick, string][])('refuses %j', async (input, why) => {
  const { start, all } = engine();
  await expect(start(input)).rejects.toThrow(why);
  expect(all('SELECT id FROM slices')).toEqual([]);
});

test.each([
  ['its merge step is off', workflow('quick', {}, { merge: { enabled: false } })],
  ['it is not a delivery workflow', workflow('research', { slug: 'quick' })],
])('a custom quick workflow is refused when %s', async (_, quick) => {
  const { start, all } = engine(quick);
  await expect(start({ intent: 'Fix it' })).rejects.toThrow('merging turned on');
  expect(all('SELECT id FROM slices')).toEqual([]);
});
