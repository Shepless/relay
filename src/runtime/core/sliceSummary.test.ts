import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { SliceRecord } from '../../shared/contracts/slices';
import { heldToBuild } from '../../shared/core';
import { coreOf } from '../landing/settle';
import type { Runtime } from '../Runtime';
import { MIGRATIONS } from '../store/migrations';
import { StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { approvedOf, heldOf, nowSaid, progressOf, proofOf, reviewOf, shownAs, SliceLog, stateOf, timesOf, triesOf } from './sliceLog';
import { summaryOf, timesAt } from './sliceSummary';

suite('a slice\'s summary kept on its row', () => {
  let tmp: string;
  let now: number;
  const clock = { now: () => now };
  const open = (migrations = MIGRATIONS) => new StoreCore({ path: path.join(tmp, 'relay.db'), clock, migrations });
  const slice = (core: StoreCore, id: string) => core.run("INSERT INTO slices (id, project, spec_path, state, created_at, updated_at) VALUES (?, '/p', ?, 'running', 0, 0)", id, `${id}.md`);
  const begun = (id: string) => ['begun', { runId: `r-${id}`, title: id, builder: 'Coder', spec: '', specPath: `${id}.md`, lanes: [], reviewers: [] }] as [string, Record<string, unknown>];
  // (one still planned, one merged, one left building and held, one held for the baseline, and one whose clock stepped
  // back while it was building: a part of each still going; an event's time is 1000 × its place unless it says)
  const histories: Record<string, [string, Record<string, unknown>, number?][]> = {
    planned: [begun('planned')],
    merged: [begun('merged'), ['state', { to: 'building' }], ['state', { to: 'testing' }], ['test', { exit: 1, tail: 'boom' }], ['state', { to: 'building' }], ['state', { to: 'testing' }], ['test', { exit: 0 }], ['state', { to: 'checking' }], ['backup', { id: 'b-1', at: 7500 }], ['state', { to: 'merged' }]],
    held: [begun('held'), ['state', { to: 'building' }], ['held', { kind: 'owner', text: 'Stuck', will: '', tried: [] }]],
    baseline: [begun('baseline'), ['state', { to: 'building' }], ['held', { kind: 'baseline', text: 'Waiting for the baseline.', will: '', tried: [] }]],
    backwards: [begun('backwards'), ['state', { to: 'building' }], ['agent_started', { role: 'build', step: 'build', taskId: 't', agent: 'Coder' }, 500]],
  };
  const writeRaw = (core: StoreCore) => {
    for (const [id, events] of Object.entries(histories)) {
      slice(core, id);
      events.forEach(([kind, data, at], i) => core.run('INSERT INTO slice_log (slice_id, seq, at, kind, data_json) VALUES (?, ?, ?, ?, ?)', id, i + 1, at ?? 1000 * (i + 1), kind, JSON.stringify(data)));
    }
  };
  /** A store from before the summary, with the histories in it, opened by a runtime started quietly (a held start). */
  const startedOnOld = async (world: TestWorld): Promise<Runtime> => {
    const old = new StoreCore({ path: world.storePath, clock: world.clock, migrations: MIGRATIONS.filter((migration) => migration.version < 72) });
    writeRaw(old);
    old.close();
    world.quiet = true;
    return world.start();
  };
  const assertEqualsReplay = (log: SliceLog, id: string) => {
    const events = log.of(id);
    const summary = summaryOf(events);
    assert.deepEqual(log.stored(id), { coreState: events.length ? (summary?.view.state ?? 'planned') : null, coreJson: summary ? JSON.stringify(summary) : null, logSeq: events.at(-1)?.seq ?? 0 });
    for (const at of summary ? [0, 5500, 1e7] : []) {
      assert.deepEqual(timesAt(summary!.times, at), timesOf(events, at), `${id} at ${at}`);
    }
  };

  setup(() => {
    tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'relay-summary-'));
    now = 1000;
  });
  teardown(() => fs.rmSync(tmp, { recursive: true, force: true }));

  test('a store from before the summary opens, and after a start (a held one) every slice with a history has it, equal to its replay', async () => {
    const world = new TestWorld();
    try {
      const runtime = await startedOnOld(world);
      for (const id of Object.keys(histories)) {
        assertEqualsReplay(runtime.pipeline.log, id);
      }
    } finally {
      await world.shutdown();
    }
  });

  test('coreOf gives what it gave before the summary, durations at a fixed clock included', async () => {
    // (what `coreOf` was before: each fact replayed from the list on every read)
    const before = (rt: Runtime, record: SliceRecord) => {
      const events = rt.pipeline.log.of(record.id);
      const shown = shownAs(events);
      if (!shown) {
        return undefined;
      }
      const failedTest = events.filter((event) => event.kind === 'test' && event.data.exit !== 0 && !event.data.none).at(-1);
      const held = heldOf(events);
      const backup = events.filter((event) => event.kind === 'backup').at(-1)?.data;
      return { ...shown, approved: approvedOf(events), view: { state: stateOf(events), held, line: progressOf(events), tries: triesOf(events), proof: proofOf(events), review: reviewOf(events), times: timesOf(events, rt.now()), now: nowSaid(events) }, output: failedTest?.kind === 'test' ? (failedTest.data.tail ?? null) : null, ...(backup ? { backup } : {}), ...(held?.kind === 'baseline' ? { waits: heldToBuild(rt.newCore.view(record.project), rt.now()) } : {}) };
    };
    const world = new TestWorld();
    try {
      const runtime = await startedOnOld(world);
      for (const at of [2500, 5500, 1e7]) {
        world.time = at;
        for (const id of Object.keys(histories)) {
          const record = { id, project: '/p' } as SliceRecord;
          assert.deepEqual(coreOf(runtime, record), before(runtime, record), `${id} at ${at}`);
        }
      }
      assert.equal(coreOf(runtime, { id: 'planned', project: '/p' } as SliceRecord), undefined);
    } finally {
      await world.shutdown();
    }
  });

  test('a row whose summary was written before it kept the backup shows it after the migration, equal to its replay', async () => {
    const world = new TestWorld();
    try {
      // (a store as it was: every summary written, in the shape from before the backup was kept in it)
      const old = new StoreCore({ path: world.storePath, clock: world.clock, migrations: MIGRATIONS.filter((migration) => migration.version < 74) });
      writeRaw(old);
      new SliceLog(old).heal();
      const json = old.get<{ json: string }>("SELECT core_json AS json FROM slices WHERE id = 'merged'")!.json;
      const { backup, ...before } = JSON.parse(json) as { backup?: unknown };
      assert.ok(backup);
      old.run("UPDATE slices SET core_json = ? WHERE id = 'merged'", JSON.stringify(before));
      old.close();
      world.quiet = true;
      const runtime = await world.start();
      assertEqualsReplay(runtime.pipeline.log, 'merged');
      assert.deepEqual(JSON.parse(runtime.pipeline.log.stored('merged')!.coreJson!).backup, { id: 'b-1', at: 7500 });
    } finally {
      await world.shutdown();
    }
  });

  test('a row whose summary is behind its history is written again at start', () => {
    const core = open();
    try {
      const log = new SliceLog(core);
      slice(core, 'one');
      log.add('one', 'begun', histories.held[0][1] as never);
      log.add('one', 'state', { to: 'building' });
      core.run("UPDATE slices SET core_state = 'planned', core_json = 'stale', log_seq = 1 WHERE id = 'one'");
      log.heal();
      assertEqualsReplay(log, 'one');
    } finally {
      core.close();
    }
  });
});
