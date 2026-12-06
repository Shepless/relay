import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Item } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';

/**
 * A slice's failed result in an earlier job's chat ("Failed … Try it again, or stop it?") no longer stands once the
 * slice is merged from a later job (docs/how-relay-works.md, "No stale state"): as tiktok had it on 2026-11-30, four
 * red cards in old chats for slices that were done.
 */
suite('A failed slice result is cleared once a later job merges the slice', function () {
  this.timeout(30000);
  let world: TestWorld;
  let runtime: Runtime;
  const SPEC = '.relay/milestones/v1/10-worker-split.md';
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };

  setup(() => {
    world = new TestWorld();
    fs.mkdirSync(path.join(world.dir, '.relay'), { recursive: true });
  });
  teardown(() => world.shutdown());

  /** Each slice whose earlier builds are set aside from now on, by its plan. */
  const counting = (): string[] => {
    const asked: string[] = [];
    const deps = runtime.sliceRecords.deps;
    const supersede = deps.supersede.bind(deps);
    deps.supersede = (project, specPath, keepRunId) => (asked.push(specPath), supersede(project, specPath, keepRunId));
    return asked;
  };
  /** `n` slices merged this week, each from a job of its own. */
  const mergedThisWeek = (dir: string, n: number) => {
    for (let i = 0; i < n; i++) {
      runtime['core'].run("INSERT INTO slices (id, project, spec_path, state, run_id, created_at, updated_at) VALUES (?, ?, ?, 'done', ?, ?, ?)", `old-${i}`, dir, `.relay/milestones/v0/${i}.md`, `old-run-${i}`, world.clock.now(), world.clock.now());
    }
  };

  test('the earlier job\'s card is left quiet, saying what became of it; a later sync changes nothing', async () => {
    runtime = await world.start();
    const dir = fs.realpathSync(world.dir);
    // (200 slices merged this week, already looked at: a sync does not go through them again)
    mergedThisWeek(dir, 200);
    runtime.sliceRecords.sync();
    const asked = counting();
    const first = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: dir }));
    const second = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: dir }));
    const failed = value(runtime.orchestrator.runCreate(first.id, { objective: 'build the worker split', specPath: SPEC })) as { runId: string };
    // (the first job failed: its chat said so, with the owner's choice)
    const card = { noticeKind: 'slice_result', state: 'failed', title: 'Worker split', text: 'Failed: its tests failed after 3 tries by Coder. Try it again, or stop it?', specPath: SPEC, receipt: '.relay/reports/slice-10-worker-split.md' };
    runtime.journal.upsertItem({ sessionId: first.id, itemId: `slice-result:${failed.runId}`, kind: 'notice', payload: card });
    runtime.orchestration.setRunState(failed.runId, 'stopped');
    // (built again in a later job, and merged)
    const merged = value(runtime.orchestrator.runCreate(second.id, { objective: 'build the worker split again', specPath: SPEC })) as { runId: string };
    runtime.sliceRecords.sync();
    const record = runtime.sliceRecords.get(dir, SPEC);
    assert.ok(record, 'its record');
    runtime['core'].run("UPDATE slices SET state = 'done', run_id = ?, merge_commit = 'abc1234', merged_at = ? WHERE id = ?", merged.runId, Date.now(), record.id);
    runtime.sliceRecords.sync();
    assert.deepEqual(asked, [SPEC], 'only the slice just merged is looked at');
    const now = runtime.journal.getItem(first.id, `slice-result:${failed.runId}`) as Item;
    assert.deepEqual([now.payload.state, now.payload.text, now.payload.failed, now.payload.specPath, now.payload.title], ['superseded', 'Failed in this job; built again later and merged as abc1234.', card.text, SPEC, 'Worker split']);
    // (once: a later sync reads and writes nothing of it again)
    const at = now.updatedAt;
    runtime.sliceRecords.sync();
    assert.equal((runtime.journal.getItem(first.id, `slice-result:${failed.runId}`) as Item).updatedAt, at);
    assert.equal(world.events('slice.result_retired').length, 1);
    assert.deepEqual(asked, [SPEC]);
  });

  test('a slice merged just before a restart has its earlier builds set aside at start', async () => {
    runtime = await world.start();
    const dir = fs.realpathSync(world.dir);
    runtime.sliceRecords.stop();
    mergedThisWeek(dir, 1);
    const asked = counting();
    runtime.sliceRecords.start();
    assert.deepEqual(asked, ['.relay/milestones/v0/0.md']);
  });
});
