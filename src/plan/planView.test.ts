import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import type { Plan } from '../shared/contracts/plan';
import type { ProductBackup } from '../shared/contracts/product';
import { readSettings } from '../shared/settings';
import { agentTools } from './agentTools';
import { createPlan, type PlanEnv } from './PlanService';

const PLAN = (what: string) => `## Outcome\n\n${what} works.\n\n## Acceptance\n\n- [ ] ${what} gives the right answer (proof: tests | id: right-answer)\n\n## Tasks\n\n- [ ] Write it\n`;

class Passing implements CommandRunner {
  async run() {
    return { code: 0, timedOut: false, tail: '' };
  }
}

type History = [string, Record<string, unknown>][];
const begun = (id: string, specPath: string): History[number] => ['begun', { runId: `r-${id}`, title: id, builder: 'Coder', spec: '', specPath, lanes: [], reviewers: [] }];
// (a merged slice, after a failed test; one the owner must look at; and one held for the baseline while building: its
// reason, its wait and its lengths depend on the clock)
const MERGED: History = [['state', { to: 'building' }], ['state', { to: 'testing' }], ['test', { exit: 1, tail: 'boom' }], ['state', { to: 'building' }], ['state', { to: 'testing' }], ['test', { exit: 0 }], ['state', { to: 'checking' }], ['state', { to: 'merged' }]];
const HELD: History = [['state', { to: 'building' }], ['held', { kind: 'owner', text: 'Stuck on the parser.', will: 'Relay waits for you.', tried: ['ran it twice'] }]];
const WAITING: History = [['state', { to: 'building' }], ['held', { kind: 'baseline', text: 'Waiting for the baseline.', will: 'It carries on by itself.', tried: [] }]];

/**
 * The Roadmap's data on the new core (the owner's Roadmap took a second to build: every slice's history was replayed at
 * every look, M19/i1). It is read from each slice's summary on its row, the same as a replay gives.
 */
suite('The Roadmap\'s data: read from each slice\'s summary, never from its history', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const stops: (() => void)[] = [];
  const env = (root: string): PlanEnv => {
    const state = new Map<string, unknown>();
    return {
      root: () => root,
      watchRecords: () => () => undefined,
      state: { get: (key) => state.get(key) as never, set: (key, value) => void state.set(key, value) },
      settings: readSettings(() => undefined),
      leadAgent: () => 'Lead',
      openChat: () => undefined,
      openToRead: async () => undefined,
      ask: async () => undefined,
      confirm: async () => true,
      openExternal: async () => undefined,
      showText: async () => undefined,
      onDispose: (stop) => void stops.push(stop),
    };
  };

  /** A project on the new core with its plan in the store, and the slices given, each with its history as written. */
  const project = async (slices: History[]) => {
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    const plan = createPlan(env(repo), runtime, () => undefined);
    assert.equal(plan.movePlan()?.state, 'moved');
    const tools = agentTools(runtime, plan, () => repo, undefined, undefined, async () => null);
    assert.equal((await tools.saveMilestone({ sessionId: 's', agent: 'Lead', chat: 'Project' }, { title: 'First things' })).problem, null);
    const milestone = plan.get().milestones[0].id;
    // (backups are kept: each finished slice's, taken just before its merge)
    const kept: ProductBackup[] = [];
    runtime.product.backups = () => kept;
    for (const [i, history] of slices.entries()) {
      const saved = await plan.saveSlice({ milestone, title: `Slice ${i}`, plan: PLAN(`Slice ${i}`), lanes: [`s${i}.txt`] }, 'Lead');
      assert.equal(saved.problem, null);
      const id = `slice-${i}`;
      const done = history.at(-1)?.[1].to === 'merged';
      job(id);
      runtime.core.run('INSERT INTO slices (id, project, spec_path, state, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, repo, saved.specPath as string, done ? 'done' : 'building', `r-${id}`, i, i);
      if (done) {
        kept.push({ id: `b-${id}`, at: i, why: `before "Slice ${i}" reaches the product`, bytes: 1 });
      }
      const backup: History = done ? [['backup', { id: `b-${id}`, at: i }]] : [];
      for (const [kind, data] of [begun(id, saved.specPath as string), ...history.slice(0, -1), ...backup, ...history.slice(-1)]) {
        world.time += 1000;
        runtime.pipeline.log.add(id, kind as never, data as never);
      }
      leftBy(id, done);
    }
    world.time += 60_000;
    return plan;
  };

  /** A slice's job as a real one has it: its chat in charge, and its builder's, each with something said in it. */
  const job = (id: string) => {
    const chat = (agentName: string) => {
      const session = runtime.journal.createSession({ agentName, runnerKind: 'test', cwd: repo });
      runtime.journal.upsertItem({ sessionId: session.id, kind: 'assistant_message', payload: { text: `${agentName} on ${id}` } });
      return session.id;
    };
    const run = runtime.orchestration.createRun({ id: `r-${id}`, objective: id, coordinatorSessionId: chat('Lead') });
    const task = runtime.orchestration.createTask({ runId: run.id, title: id, spec: '', role: 'build' });
    const coder = chat('Coder');
    assert.ok(runtime.orchestration.createDispatch({ taskId: task.id, agentName: 'Coder', sessionId: coder }).ok);
    // (a reply of its builder's that spent tokens, a different number for each slice)
    runtime.core.run("INSERT INTO turns (id, session_id, ordinal, source, state, created_at, input_tokens, cache_read_tokens, output_tokens) VALUES (?, ?, 1, 'user', 'done', ?, ?, 20, 30)", `t-${id}`, coder, world.time + 1, 100 + Number(id.split('-')[1]));
  };

  /** What a slice's build left besides its history: a ruled check, a ticked task, evidence, a revision, and (done) the owner's look. */
  const leftBy = (id: string, done: boolean) => {
    const { core } = runtime;
    core.run("UPDATE slices SET stamp = 'st-1' WHERE id = ?", id);
    core.run("INSERT INTO slice_checks (slice_id, check_id, n, status, reason, evidence, spec, ruled_by, ruled_at, stamp) SELECT s.id, 'right-answer', 1, 'met', NULL, '[\"a.test.ts\"]', p.body_hash, 'Reviewer', 5, 'st-1' FROM slices s JOIN plan_specs p ON s.spec_path LIKE '%' || p.path WHERE s.id = ?", id);
    core.run('INSERT INTO slice_tasks (slice_id, n, done_by, done_at) VALUES (?, 1, ?, 6)', id, 'Coder');
    core.run("INSERT INTO slice_evidence (slice_id, check_id, kind, result, text, files, stamp, phase, recorded_by, at) VALUES (?, 'right-answer', 'review', 'failed', 'no-evidence', '[\"a.ts\"]', 'st-1', '', 'Reviewer', 7), (?, NULL, 'test', 'passed', '', '[]', 'st-0', '', 'Relay', 8)", id, id);
    core.run('INSERT INTO slice_revisions (slice_id, n, commit_id, stamp, met, total, at) VALUES (?, 1, ?, ?, 0, 1, 9), (?, 2, ?, ?, 1, 1, 10)', id, 'c1', 'st-0', id, 'c2', 'st-1');
    if (done) {
      core.run('INSERT INTO delivered_seen (slice_id, seen_at) VALUES (?, 11)', id);
    }
  };

  /** The SQL a look runs: every statement, in order. */
  const statementsOf = (look: () => unknown): string[] => {
    const said: string[] = [];
    const core = runtime.core;
    const { get, all, run } = core;
    core.get = ((sql: string, ...params: never[]) => (said.push(sql), get.call(core, sql, ...params))) as typeof core.get;
    core.all = ((sql: string, ...params: never[]) => (said.push(sql), all.call(core, sql, ...params))) as typeof core.all;
    core.run = ((sql: string, ...params: never[]) => (said.push(sql), run.call(core, sql, ...params))) as typeof core.run;
    try {
      look();
    } finally {
      // (the class's own methods again)
      for (const name of ['get', 'all', 'run'] as const) {
        delete (core as Partial<typeof core>)[name];
      }
    }
    return said;
  };

  setup(() => {
    world = new TestWorld();
    world.commands = new Passing();
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((root) => (root === repo ? records : path.join(root, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'owner@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useStoredPlans(undefined);
    useRecordsRoot((root) => path.join(root, '.relay'));
  });

  test('building it over finished slices reads no history, and more slices add only the statements of the deferred reader', async () => {
    const plan = await project([MERGED, MERGED, MERGED, MERGED, MERGED, MERGED]);
    plan.get();
    const all = statementsOf(() => plan.get());
    assert.deepEqual(all.filter((sql) => /slice_log/.test(sql)), [], 'a slice\'s history was read');
    assert.equal(all.filter((sql) => /^SELECT tasks\.run_id AS runId, tasks\.role AS role, SUM/.test(sql)).length, 1, 'the token totals took more than one query');
    // (the same look with half of them gone: what each slice costs is what the two differ by, over three)
    runtime.core.run("DELETE FROM slices WHERE id IN ('slice-3', 'slice-4', 'slice-5')");
    const half = statementsOf(() => plan.get());
    // (each statement, by how many more times the look with more slices ran it)
    const count = (list: string[]) => list.reduce((of, sql) => of.set(sql, (of.get(sql) ?? 0) + 1), new Map<string, number>());
    const [more, fewer] = [count(all), count(half)];
    // (every statement that grew, named by the deferred reader it is of, with how many more times it ran per slice;
    // one of no reader named is a statement per slice this slice was to remove)
    const grew = [...more].flatMap(([sql, n]) => (n > (fewer.get(sql) ?? 0) ? [[DEFERRED.find(([, of]) => of.test(sql))?.[0] ?? sql, (n - (fewer.get(sql) ?? 0)) / 3] as const] : []));
    assert.deepEqual(Object.fromEntries(grew), PER_SLICE, 'three more finished slices ran statements beyond the deferred reader');
    assert.equal(all.length - half.length, 3 * Object.values(PER_SLICE).reduce((sum, n) => sum + n, 0));
  });

  test('the Roadmap\'s data from the summaries is deep-equal to a replay of each history, a building slice\'s state, reason and lengths too, at a fixed clock', async () => {
    const plan = await project([MERGED, HELD, MERGED, WAITING]);
    const fromSummaries: Plan = plan.get();
    const [merged, held, , waiting] = fromSummaries.milestones[0].slices;
    assert.equal(held.record?.state, 'failed');
    assert.equal(held.record?.core?.held?.text, 'Stuck on the parser.');
    assert.equal(waiting.record?.state, 'building');
    assert.equal(waiting.record?.core?.held?.kind, 'baseline');
    assert.match(waiting.record?.detail ?? '', /^waiting/);
    assert.deepEqual([waiting.record?.core?.times.building, waiting.record?.core?.times.held], [BUILDING, 60_000]);
    // (what its build left is read for the project at once, the same as for it alone)
    assert.deepEqual([merged.checks?.[0].status, merged.tasks?.[0].done, merged.evidence?.map((one) => one.current), merged.revisions?.map((one) => one.current), merged.delivered?.seen, !!merged.record?.tokens, merged.delivered?.restore?.id], ['met', true, [true, false], [false, true], true, true, 'b-slice-0']);
    // (each slice's token totals, read for the project at once, are what its own reader gives it alone)
    assert.deepEqual(fromSummaries.milestones[0].slices.map((slice) => slice.record?.tokens), [0, 1, 2, 3].map((i) => runtime.sliceRecords.tokens(`r-slice-${i}`)));
    // (with no summary on a row, its history is replayed: what every look did before)
    runtime.core.run('UPDATE slices SET core_json = NULL');
    assert.deepEqual(JSON.parse(JSON.stringify(plan.get())), JSON.parse(JSON.stringify(fromSummaries)));
  });
});

/**
 * The reader a look at the Roadmap still runs once per slice, deferred to its own follow-up slice in M19: the chat
 * to show for it (`workChat`, for its job's two chats: "The Roadmap finds every slice's work chat with a f…", M19/14).
 * (Its backup, which this fixture keeps, is read from its summary: M19/12; its token totals, for every slice at once, by
 * one query: M19/13.)
 */
const DEFERRED: [string, RegExp][] = [
  ['workChat: its job', /FROM runs WHERE id = \?$/],
  ['workChat: its job\'s agents', /FROM dispatches WHERE task_id IN \(SELECT id FROM tasks WHERE run_id = \?\)/],
  ['workChat: each chat is not Relay\'s own', /^SELECT internal FROM sessions WHERE id = \?/],
  ['workChat: each chat', /FROM sessions WHERE id = \?$/],
  ['workChat: when each chat last said something', /FROM items WHERE session_id = \? AND hidden = 0/],
  ['workChat: whether each chat is replying', /FROM turns WHERE session_id = \? AND state = 'running'/],
];
const PER_SLICE: Record<string, number> = {
  'workChat: its job': 1,
  'workChat: its job\'s agents': 1,
  'workChat: each chat': 2,
  'workChat: each chat is not Relay\'s own': 2,
  'workChat: when each chat last said something': 2,
  'workChat: whether each chat is replying': 2,
};

/** How long the slice held for the baseline was building, at the fixed clock: from its build's start to now, its hold within it. */
const BUILDING = 61_000;
