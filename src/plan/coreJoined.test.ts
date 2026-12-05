// test-seconds: 12
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import { loadWorkspaceRoadmap, readSliceSpec } from '../roadmap/Roadmap';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { heldOf, stateOf, type LogEvent } from '../runtime/core/sliceLog';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { readSettings } from '../shared/settings';
import { createPlan, type PlanEnv } from './PlanService';
import { slicePlanOf } from './runtimeDeps';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const steps = (...list: Record<string, unknown>[]) => list;
const NOT_ASKED = 'what it does now';
const PLAN = (what: string) => `## Outcome\n\n${what} works.\n\n## Acceptance\n\n- [ ] ${what} gives the right answer (proof: tests | id: right-answer)\n\n## Tasks\n\n- [ ] Write it\n`;

/** The project's commands, scripted: each run takes the next result (the last one repeats). */
class Commands implements CommandRunner {
  results: { code: number | null; tail?: string }[] = [{ code: 0 }];
  async run() {
    const result = this.results.length > 1 ? (this.results.shift() as { code: number | null; tail?: string }) : this.results[0];
    return { code: result.code, timedOut: false, tail: result.tail ?? '' };
  }
}

/**
 * The plan in Relay's store and the six-state pipeline as one system
 * (docs/plans/relay-core.md, stages 3 and 4): the plan service the screens and the agents' tools use, on an engine
 * with scripted agents and a real repository.
 */
suite('The new core joined to the rest: the plan in the store, the pipeline', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  let commands: Commands;
  const stops: (() => void)[] = [];
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  const record = (specPath: string) => runtime.sliceRecords.get(repo, specPath);
  const events = (specPath: string) => ((slice) => (slice ? runtime.pipeline.log.of(slice.id) : []))(record(specPath));
  const kinds = (specPath: string) => events(specPath).map((event) => (event.kind === 'state' ? `→${event.data.to}` : event.kind === 'held' ? `held:${event.data.kind}` : event.kind === 'agent_started' ? `${event.data.role}:${event.data.reason ?? event.data.ask ?? ''}` : event.kind));
  const merged = async (specPath: string) => {
    await waitFor(`${specPath} to be merged or held for the owner`, () => stateOf(events(specPath)) === 'merged' || heldOf(events(specPath))?.kind === 'owner', 60000);
    assert.equal(stateOf(events(specPath)), 'merged', kinds(specPath).join(' '));
    await waitFor('its record to say done', () => record(specPath)?.state === 'done');
  };
  const env = (root: string, state = new Map<string, unknown>()): PlanEnv => {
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
  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    commands = new Commands();
    world.commands = commands;
    // (a slice's plan is read as the app reads it: through the one reader, from the store or from the files)
    world.slicePlan = slicePlanOf as typeof world.slicePlan;
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.agents.Reviewer = { onDispatch: steps({ relay: { tool: 'verdict', args: { verdict: 'approve' } } }) };
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useStoredPlans(undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  // ---- 5. The plan in the store and the pipeline --------------------------------------------------------------

  test('a slice whose plan is in the store is built by the pipeline from that plan; "does now" falls back to its outcome; Revert and Changes go through the same six states; deleting it takes its plan and its event list with it', async () => {
    const count = path.join(world.dir, 'coder-count');
    // The builder writes the file for the first slice and for the change; for the Revert it changes nothing itself.
    // Asked what it does now it says nothing, so the plan's own outcome is what is said
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'a.txt', text: 'built\n' }, unless: `${NOT_ASKED}|changes-to`, nth: { file: count, is: [1] } },
      { write: { path: 'a.txt', text: 'changed\n' }, only: 'changes-to', unless: NOT_ASKED },
    );
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    // (the old loop's news of a finished job, left from before the switch: not kept on the new core)
    const state = new Map<string, unknown>([['relay.plan.finished', [{ runId: 'old-run', specPath: '.relay/milestones/m1/01-a.md', title: 'Old', at: 1, sessionId: 'gone', chatDone: true, dismissed: true, landed: true }]]]);
    const plan = createPlan(env(repo, state), runtime, () => undefined);
    await waitFor('the old loop\'s news to be cleared', () => (state.get('relay.plan.finished') as unknown[]).length === 0);
    assert.equal(plan.movePlan()?.state, 'moved');
    assert.equal(plan.planInStore(), true);
    // A Side Request, written and started as Lead does it: its plan is rows, and its page is written from them
    const saved = await plan.saveSlice({ milestone: 'Side Requests', title: 'The parser', plan: PLAN('The parser') }, 'Lead');
    const spec = saved.specPath as string;
    assert.deepEqual([saved.problem, spec], [null, '.relay/milestones/side-requests/01-the-parser.md']);
    assert.deepEqual(slicePlanOf(repo, spec), { title: 'The parser', outcome: 'The parser works.', lanes: [], reviewers: [] });
    assert.equal((await plan.build(spec)).problem, null);
    await merged(spec);
    // Begun from the plan as the one reader gives it, and nothing of the removed gates was waited on
    const begun = events(spec).find((event): event is LogEvent<'begun'> => event.kind === 'begun');
    assert.deepEqual([begun?.data.title, begun?.data.specPath, begun?.data.reviewers], ['The parser', spec, []]);
    assert.deepEqual(kinds(spec).filter((kind) => kind.startsWith('→')), ['→building', '→testing', '→checking', '→merged']);
    assert.equal(read('a.txt'), 'built\n');
    assert.equal(record(spec)?.doesNow, 'The parser works.', 'the plan\'s outcome, not its title');
    assert.deepEqual(events(spec).filter((event): event is LogEvent<'does_now'> => event.kind === 'does_now').map((event) => [event.data.from, event.data.text]), [['plan', 'The parser works.']]);
    // Revert: a new slice whose copy has the revert in it before its builder starts; tested, checked and merged like any slice
    const reverted = await plan.revertDone(spec, false);
    assert.equal(reverted.problem, null);
    const revert = reverted.specPath as string;
    await waitFor('the revert to be started', () => !!record(revert));
    await merged(revert);
    assert.equal(runtime.pipeline.owns((record(revert) as { id: string }).id), true, 'through the pipeline');
    assert.deepEqual(kinds(revert).filter((kind) => kind.startsWith('→')), ['→building', '→testing', '→checking', '→merged']);
    assert.equal(events(revert).find((event): event is LogEvent<'begun'> => event.kind === 'begun')?.data.title, 'Revert The parser');
    assert.deepEqual(events(revert).filter((event): event is LogEvent<'diff'> => event.kind === 'diff').map((event) => [event.data.files, event.data.paths]), [[1, ['a.txt']]], 'the revert is what its copy holds');
    assert.equal(events(revert).find((event): event is LogEvent<'check'> => event.kind === 'check')?.data.tier, 'small');
    assert.equal(read('a.txt'), 'original\n');
    assert.equal(record(spec)?.state, 'done', 'the slice it reverts stays done: history is not rewritten');
    assert.equal(git('log', '--format=%s', 'main').split('\n').length, 3);
    // Request changes: "Changes to …" is a slice of its own, through the same pipeline
    const asked = await plan.changeDone(spec, 'print the count too');
    assert.equal(asked.problem, null);
    const change = asked.specPath as string;
    await waitFor('the change to be started', () => !!record(change));
    await merged(change);
    assert.equal(runtime.pipeline.owns((record(change) as { id: string }).id), true);
    assert.equal(events(change).find((event): event is LogEvent<'begun'> => event.kind === 'begun')?.data.title, 'Changes to The parser');
    assert.equal(read('a.txt'), 'changed\n');
    assert.equal(record(change)?.doesNow, 'Print the count too.');
    // Deleted: its plan's rows and its event list go with its record
    const sliceId = (record(change) as { id: string }).id;
    assert.equal(runtime.pipeline.log.of(sliceId).length > 0, true);
    assert.equal(await plan.deleteSlice(change), null);
    assert.equal(record(change), undefined);
    assert.deepEqual(runtime.pipeline.log.of(sliceId), []);
    assert.equal(runtime.pipeline.owns(sliceId), false);
    assert.equal(typeof readSliceSpec(repo, change), 'string', 'its plan is no longer in the store');
    assert.equal(loadWorkspaceRoadmap(repo).milestones.flatMap((milestone) => milestone.slices).some((slice) => slice.specPath === change), false);
    assert.equal(fs.existsSync(path.join(records, change.replace(/^\.relay\//, ''))), false, 'nor its page');
  });
});
