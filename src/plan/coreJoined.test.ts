// test-seconds: 12
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import { loadWorkspaceRoadmap, readSliceSpec } from '../roadmap/Roadmap';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { NEVER_SWITCH, neverSwitched, SWITCH_EXISTING } from '../runtime/core/NewCore';
import { heldOf, stateOf, type LogEvent } from '../runtime/core/sliceLog';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { readySaid } from '../shared/core';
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
 * The plan in Relay's store and the six-state pipeline as one system, and a project switched over to both by itself
 * (docs/plans/relay-core.md, stages 3 and 4): the plan service the screens and the agents' tools use, on an engine
 * with scripted agents and a real repository.
 */
suite('The new core joined to the rest: the plan in the store, the pipeline, and switching a project over', function () {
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
  const notes = () => runtime.projectChats.notes(repo).map((note) => note.text);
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
  const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
  /** A plan as files, as a project Relay already has keeps it: one milestone, one slice. */
  const planAsFiles = (): string => {
    write(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First things\n\n- status: active\n');
    write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First things\nmilestone: m1\n---\n\n- [ ] `01-parser.md` The parser\n');
    write(path.join(records, 'milestones', 'm1', '01-parser.md'), `---\ntitle: The parser\n---\n\n${PLAN('The parser')}`);
    return '.relay/milestones/m1/01-parser.md';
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

  // ---- 8. A project Relay already has, switched over by itself -----------------------------------------------

  test('a project Relay already has is switched by itself (the constant); never one whose folder is named for argus, whatever is said; and nothing at all where switching is off', async () => {
    assert.equal(SWITCH_EXISTING, true, 'on since the proofs on copies of tiktok and wan-editor (2026-11-30)');
    assert.deepEqual(NEVER_SWITCH, ['argus']);
    assert.deepEqual(['/Users/x/Development/argus', '/Users/x/Development/Argus-next', '/Users/x/argus/tools', '/Users/x/Development/wan-editor'].map(neverSwitched), [true, true, false, false], 'by the folder\'s own name');
    const spec = planAsFiles();
    runtime = await world.start();
    const plan = createPlan(env(repo), runtime, () => undefined);
    // Switching off: nothing is run, moved, switched or said
    assert.equal(await plan.switchOver({ enabled: false }), 'off');
    assert.deepEqual([runtime.newCore.on(repo), plan.planInStore(), runtime.newCore.baselineOf(repo), notes()], [false, false, undefined, []]);
    assert.equal(typeof readSliceSpec(repo, spec), 'object');
    // argus: skipped whatever the constant says
    const argus = path.join(fs.realpathSync(world.dir), 'argus');
    execFileSync('git', ['init', '-q', '-b', 'main', argus]);
    const other = createPlan(env(argus), runtime, () => undefined);
    assert.equal(await other.switchOver({ enabled: true }), 'never');
    assert.deepEqual([runtime.newCore.on(argus), other.planInStore(), runtime.newCore.baselineOf(argus), runtime.projectChats.notes(argus)], [false, false, undefined, []]);
    // (and as the engine asks at its start, with nothing said of whether: the constant alone never switches it either)
    assert.equal(await other.switchOver(), 'never');
    const next = path.join(fs.realpathSync(world.dir), 'Argus-next');
    execFileSync('git', ['init', '-q', '-b', 'main', next]);
    assert.equal(await createPlan(env(next), runtime, () => undefined).switchOver(), 'never');
    assert.deepEqual([runtime.newCore.on(argus), runtime.newCore.on(next), runtime.newCore.switching(argus), runtime.newCore.switching(next)], [false, false, false, false]);
    // Any other project is, by the constant alone
    assert.equal(await plan.switchOver(), 'switched');
    await runtime.newCore.settled();
    assert.deepEqual([runtime.newCore.on(repo), plan.planInStore()], [true, true]);
  });

  test('it is switched when its baseline passes and its plan moves into the store identically, once, and a note says what happened; turned off again it is not switched a second time', async () => {
    const spec = planAsFiles();
    runtime = await world.start();
    const plan = createPlan(env(repo), runtime, () => undefined);
    assert.equal(runtime.newCore.on(repo), false);
    assert.equal(await plan.switchOver({ enabled: true }), 'switched');
    await runtime.newCore.settled();
    assert.deepEqual([runtime.newCore.on(repo), plan.planInStore(), runtime.newCore.baselineOf(repo)?.state], [true, true, 'passed']);
    assert.equal(slicePlanOf(repo, spec)?.title, 'The parser', 'its plan reads from the store as it did from its files');
    assert.equal(notes().length, 1);
    assert.match(notes()[0], /^Relay switched this project to its new core: it builds and merges every slice in copies of its own\. Ready to build: checked just now · installs and its tests pass in \d+ s\. You can turn it off in Settings\.$/);
    // The check that it can be built ran once: turning the new core on did not run it a second time
    assert.equal(world.logged.filter((line) => line.event === 'baseline.started').length, 1);
    // The owner turns it off in Settings: that stands at the next start
    await runtime.newCore.set(repo, false);
    assert.equal(await plan.switchOver({ enabled: true }), 'decided');
    assert.equal(runtime.newCore.on(repo), false);
    assert.equal(notes().length, 1);
  });

  test('its baseline fails: it stays on the old path, nothing is moved, and a note says exactly why; it is not tried again by itself', async () => {
    planAsFiles();
    commands.results = [{ code: 1, tail: '1 failing\n' }];
    runtime = await world.start();
    const plan = createPlan(env(repo), runtime, () => undefined);
    assert.equal(await plan.switchOver({ enabled: true }), 'refused');
    assert.deepEqual([runtime.newCore.on(repo), plan.planInStore()], [false, false]);
    assert.equal(runtime.newCore.holds(repo), undefined, 'a failed baseline holds nothing up while the new core is off');
    assert.equal(notes().length, 1);
    assert.match(notes()[0], /^Relay did not switch this project to its new core, because it could not install and test it in a fresh copy of it\. Its tests do not pass in a fresh copy: `npm test` ended with exit code 1 on the project as it is, before any slice\. Nothing was changed: it is built and merged as before\. Once that is put right you can turn the new core on in Settings\.$/);
    commands.results = [{ code: 0 }];
    assert.equal(await plan.switchOver({ enabled: true }), 'decided');
    assert.equal(runtime.newCore.on(repo), false);
  });

  test('its plan would read differently from the store: it stays on the old path with its plan files, and a note says why', async () => {
    const spec = planAsFiles();
    runtime = await world.start();
    const plan = createPlan(env(repo), runtime, () => undefined);
    // (the store is made to read a slice's title differently, as a fault in the move would)
    const rows = runtime.planRows;
    const reading = rows.read.bind(rows);
    rows.read = ((root: string, options?: Parameters<typeof rows.read>[1]) => {
      const data = reading(root, options);
      if (data && options?.staged) {
        for (const one of data.specs) {
          one.title = `${one.title}!`;
        }
      }
      return data;
    }) as typeof rows.read;
    assert.equal(await plan.switchOver({ enabled: true }), 'refused');
    rows.read = reading;
    assert.deepEqual([runtime.newCore.on(repo), plan.planInStore()], [false, false]);
    assert.equal(slicePlanOf(repo, spec)?.title, 'The parser');
    const said = notes();
    assert.equal(said.some((note) => /^Relay did not switch this project to its new core, because its plan reads differently from Relay's store than from its files \(\d+ differences?\)\. Nothing was changed: it keeps its plan files, and is built and merged as before\.$/.test(note)), true, said.join('\n'));
  });

  test('a slice in flight on the old path is left to finish there: the switch waits for it, looking again, and switches once it is merged', async () => {
    const spec = planAsFiles();
    const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' } }, { wait: 350 }, report({ files: ['a.txt'] }));
    world.agents.Critic.onDispatch = steps(report({ verdict: 'approved' }));
    world.slicePlan = () => ({ title: 'The parser', lanes: [], reviewers: ['Critic'] });
    runtime = await world.start();
    const plan = createPlan(env(repo), runtime, () => undefined);
    const started = await runtime.request('slice.start', { specPath: spec, cwd: repo, agentName: 'Lead' });
    assert.equal(started.ok, true, JSON.stringify(started));
    await waitFor('the slice to be building on the old path', () => record(spec)?.state === 'building');
    let outcome: string | undefined;
    const switching = plan.switchOver({ enabled: true, everyMs: 40 }).then((result) => (outcome = result));
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual([outcome, runtime.newCore.on(repo), plan.planInStore(), runtime.newCore.baselineOf(repo)], [undefined, false, false, undefined], 'nothing is done while it is being built');
    await waitFor('the slice to be merged on the old path', () => record(spec)?.state === 'done', 60000);
    assert.equal(runtime.pipeline.owns((record(spec) as { id: string }).id), false, 'it finished the way it was started');
    await switching;
    assert.equal(outcome, 'switched');
    assert.deepEqual([runtime.newCore.on(repo), plan.planInStore()], [true, true]);
    await runtime.newCore.settled();
  });

  test('while a project is being switched nothing new is started in it: a slice asked for, or waiting in the queue, says so on its line and is built on the new core by itself once the project is switched', async () => {
    const first = planAsFiles();
    write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First things\nmilestone: m1\n---\n\n- [ ] `01-parser.md` The parser\n- [ ] `02-printer.md` The printer\n');
    write(path.join(records, 'milestones', 'm1', '02-printer.md'), `---\ntitle: The printer\n---\n\n${PLAN('The printer')}`);
    const second = '.relay/milestones/m1/02-printer.md';
    const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });
    // The first is built the old way (it reports); the second by the pipeline (its reply simply ends)
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: 'printer' }, { wait: 350, unless: 'printer' }, { ...report({ files: ['a.txt'] }), unless: 'printer' }, { write: { path: 'b.txt', text: 'printed\n' }, only: 'printer', unless: NOT_ASKED });
    world.agents.Critic.onDispatch = steps(report({ verdict: 'approved' }));
    world.slicePlan = ((root: string, spec: string) => (spec === first ? { title: 'The parser', lanes: [], reviewers: ['Critic'] } : slicePlanOf(root, spec))) as typeof world.slicePlan;
    runtime = await world.start();
    const plan = createPlan(env(repo), runtime, () => undefined);
    const lineOf = (spec: string) => plan.get().milestones.flatMap((milestone) => milestone.slices).find((slice) => slice.specPath === spec)?.line;
    const started = await runtime.request('slice.start', { specPath: first, cwd: repo, agentName: 'Lead' });
    assert.equal(started.ok, true, JSON.stringify(started));
    await waitFor('the first slice to be building on the old path', () => record(first)?.state === 'building');
    assert.equal(runtime.newCore.switching(repo), false);
    let outcome: string | undefined;
    const switching = plan.switchOver({ enabled: true, everyMs: 40 }).then((result) => (outcome = result));
    assert.equal(runtime.newCore.switching(repo), true);
    // Asked for while Relay waits for the first to finish: it is not started on the old path, it waits
    const asked = await plan.build(second);
    assert.deepEqual(asked, { problem: 'Relay is moving this project to its new core, which takes as long as installing and testing it once in a fresh copy. This slice starts by itself when that is done.', waits: true });
    assert.deepEqual(await plan.buildWhenReady(second), { problem: null, queued: true });
    // (and the queue, looked at again as it is at every change, starts nothing either)
    await plan.drain();
    assert.deepEqual([record(second), runtime.activeSpecs().some((entry) => entry.specPath === second)], [undefined, false]);
    assert.equal(lineOf(second), 'Plan · waiting: Relay is moving this project to its new core');
    // The Project page's line and the row in Settings say the same, from the plan's own word on the new core
    assert.deepEqual([plan.get().core?.on, plan.get().core?.switching], [false, true]);
    assert.equal(readySaid(plan.get().core, Date.now())?.text, 'Relay is moving this project to its new core');
    await switching;
    assert.equal(outcome, 'switched');
    assert.deepEqual([runtime.newCore.switching(repo), runtime.newCore.on(repo), record(first)?.state], [false, true, 'done']);
    assert.equal(runtime.pipeline.owns((record(first) as { id: string }).id), false, 'the one in flight finished the way it was started');
    // The one that waited is started by Relay itself, on the new core, and merged
    await waitFor('the second slice to be started by itself', () => !!record(second));
    assert.equal(runtime.pipeline.owns((record(second) as { id: string }).id), true);
    await merged(second);
    assert.equal(read('b.txt'), 'printed\n');
    await runtime.newCore.settled();
  });

  test('a project that is not switched (its baseline fails) starts what waited in its queue as before', async () => {
    const spec = planAsFiles();
    const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' } }, report({ files: ['a.txt'] }));
    world.agents.Critic.onDispatch = steps(report({ verdict: 'approved' }));
    world.slicePlan = () => ({ title: 'The parser', lanes: [], reviewers: ['Critic'] });
    commands.results = [{ code: 1, tail: '1 failing\n' }];
    runtime = await world.start();
    const plan = createPlan(env(repo), runtime, () => undefined);
    // (the queue as a start finds it: the slice was asked for before Relay was closed)
    runtime.newCore.setSwitching(repo, true);
    assert.deepEqual(await plan.buildWhenReady(spec), { problem: null, queued: true });
    runtime.newCore.setSwitching(repo, false);
    assert.equal(await plan.switchOver({ enabled: true }), 'refused');
    assert.deepEqual([runtime.newCore.on(repo), runtime.newCore.switching(repo)], [false, false]);
    await waitFor('the slice that waited to be started the old way', () => !!record(spec));
    assert.equal(runtime.pipeline.owns((record(spec) as { id: string }).id), false);
    commands.results = [{ code: 0 }];
    await waitFor('it to be merged', () => record(spec)?.state === 'done', 60000);
  });
});
