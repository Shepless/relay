// test-seconds: 17
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { currentWorkflowWords, correctAgentFiles, withShippedAccess } from '../config/agentWords';
import { useStoredPlans } from '../roadmap/PlanFiles';
import { deriveSliceStatus } from '../roadmap/Roadmap';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { heldOf, stateOf, type LogEvent } from '../runtime/core/sliceLog';
import { Upkeep } from '../runtime/knowledge/Upkeep';
import { OLD_CORE_TOOLS, toolsFor, type ToolContext } from '../runtime/orchestration/tools';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { readSettings } from '../shared/settings';
import { agentTools } from './agentTools';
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
/** What a builder that declines on purpose reports (wan-editor, slice f0ee5d96, 2026-11-30). */
const DECLINED = 'Not built, on purpose: the owner said no to the paid run this slice needs. Lead: please move it back to Todo.';
const decline = { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'failed', summary: DECLINED } } };

class Commands implements CommandRunner {
  results: { code: number | null; tail?: string }[] = [{ code: 0 }];
  async run() {
    const result = this.results.length > 1 ? (this.results.shift() as { code: number | null; tail?: string }) : this.results[0];
    return { code: result.code, timedOut: false, tail: result.tail ?? '' };
  }
}

/**
 * The findings of the audit of v2.0.0 on switched projects (docs/plans/v2-audit-2026-11-30.md), each proven fixed at
 * its root: on an engine with scripted agents, a real repository and the plan in Relay's store, as the app runs it.
 */
suite('The audit of v2.0.0, fixed: a slice of the new core, end to end', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  const stops: (() => void)[] = [];
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const record = (specPath: string) => runtime.sliceRecords.get(repo, specPath);
  const events = (specPath: string) => ((slice) => (slice ? runtime.pipeline.log.of(slice.id) : []))(record(specPath));
  const kinds = (specPath: string) => events(specPath).map((event) => (event.kind === 'state' ? `→${event.data.to}` : event.kind === 'held' ? `held:${event.data.kind}` : event.kind === 'agent_started' ? `${event.data.role}:${event.data.reason ?? ''}` : event.kind === 'agent_ended' ? `ended:${event.data.why ?? 'ok'}` : event.kind));
  const builds = (specPath: string) => events(specPath).filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build');
  const merged = async (specPath: string) => {
    await waitFor(`${specPath} to be merged or held for the owner`, () => stateOf(events(specPath)) === 'merged' || heldOf(events(specPath))?.kind === 'owner', 60000);
    assert.equal(stateOf(events(specPath)), 'merged', kinds(specPath).join(' '));
    await waitFor('its record to say done', () => record(specPath)?.state === 'done');
  };
  const questions = () => runtime.journal.listSessions().flatMap((session) => runtime.journal.listItems(session.id)).filter((item) => item.kind === 'question' && item.payload.state === 'open');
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
  /** The engine on the new core with the plan in its store, and one Side Request written as Lead writes one. */
  const started = async () => {
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    const plan = createPlan(env(repo), runtime, () => undefined);
    assert.equal(plan.movePlan()?.state, 'moved');
    runtime.relayActions = agentTools(runtime, plan, () => repo, undefined, undefined, async () => null);
    const saved = await plan.saveSlice({ milestone: 'Side Requests', title: 'The parser', plan: PLAN('The parser') }, 'Lead');
    assert.equal(saved.problem, null);
    return { plan, spec: saved.specPath as string };
  };
  const sliceOf = (plan: ReturnType<typeof createPlan>, spec: string) => plan.get().milestones.flatMap((milestone) => milestone.slices).find((slice) => slice.specPath === spec);

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    world.inCharge = 'Lead';
    world.commands = new Commands();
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

  // ---- 1. A builder that declines on purpose --------------------------------------------------------------------

  test('1. a builder that reports it did not build on purpose is never restarted: the slice is held with its own words as the one question, "Put it back to Planned" or "Build it again"; put back, it is Planned with its copy gone, and built later from its plan', async () => {
    const count = path.join(world.dir, 'coder-count');
    world.agents.Coder.onDispatch = steps({ ...decline, unless: NOT_ASKED, nth: { file: count, is: [1] } }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED, nth: { file: count, is: [2] } });
    const { plan, spec } = await started();
    assert.equal((await plan.build(spec)).problem, null);
    await waitFor('the slice to be held for the owner', () => heldOf(events(spec))?.kind === 'owner', 60000);
    // Never started again by itself: one build, ended as declined, and the hold names it
    await new Promise((resolve) => setTimeout(resolve, 300));
    assert.equal(builds(spec).length, 1, kinds(spec).join(' '));
    assert.deepEqual(events(spec).filter((event): event is LogEvent<'agent_ended'> => event.kind === 'agent_ended').map((event) => event.data.why), ['declined']);
    const held = heldOf(events(spec));
    assert.equal(held?.declined, true);
    assert.match(held?.text ?? '', /^Coder did not build "The parser", on purpose: Not built, on purpose: the owner said no to the paid run this slice needs\. Put it back to Planned, or build it again\?$/);
    // One question, with the two named answers; never a bare Retry, never the builder's own question again
    const asked = questions();
    assert.equal(asked.length, 1);
    assert.deepEqual((asked[0].payload.options as { label: string }[]).map((option) => option.label), ['Put it back to Planned', 'Build it again']);
    await waitFor('its record to say failed', () => record(spec)?.state === 'failed');
    const shown = runtime.sliceRecords.view(record(spec) as NonNullable<ReturnType<typeof record>>);
    assert.equal(shown.failure?.owner, 'declined');
    assert.equal(shown.retry, 'build', 'held at Build, not shown as stopped while merging');
    // Its Activity says what the builder said, not that an agent crashed
    const said = (await runtime.request('slice.activity', { project: repo, specPath: spec })) as { ok: true; value: { text: string }[] };
    assert.equal(said.value.some((entry) => /did not finish/.test(entry.text)), false);
    assert.equal(said.value.some((entry) => entry.text.startsWith('did not build it, on purpose: Not built, on purpose')), true);
    // Put back to Planned: its job stopped, its copy removed, and every screen reads it as Planned
    const copy = runtime.orchestration.getRun(record(spec)?.runId as string)?.worktreeId as string;
    const id = record(spec)?.id;
    assert.equal(await plan.putBack(spec), null);
    // (its stored row is kept for its history, and reads as Planned to every reader: no record, not "stopped")
    assert.equal(record(spec), undefined);
    const sliceState = (runtime.fullRuns as unknown as { deps: { sliceState(project: string, specPath: string): string | undefined } }).deps.sliceState;
    assert.equal(sliceState(repo, spec), undefined, 'Runtime.sliceState reads it as Planned');
    const after = (await runtime.request('slice.activity', { project: repo, specPath: spec })) as { ok: true; value: unknown[] };
    assert.deepEqual(after.value, [], 'its Activity is a Planned slice\'s');
    assert.equal(stateOf(runtime.pipeline.log.of(id as string)), 'planned');
    assert.equal(runtime.worktrees?.get(copy)?.state, 'removed');
    assert.deepEqual(questions(), [], 'its question is closed');
    const planned = sliceOf(plan, spec);
    assert.deepEqual([planned?.record, planned?.line], [null, 'Plan · ready to build']);
    assert.deepEqual(runtime.pipeline.log.unfinished(), [], 'nothing for the pipeline to move');
    // Built again later: from its plan, as a new build (its kept row taken up again by attach), and merged
    assert.equal((await plan.build(spec)).problem, null);
    await waitFor('its record to be taken up again', () => !!record(spec));
    assert.equal(record(spec)?.id, id, 'the same record, with its history');
    await merged(spec);
    assert.equal(git('show', 'main:a.txt'), 'built');
    assert.equal(builds(spec).length, 2);
  });

  test('1. "Build it again": the builder is given the build once more, told that the owner has read what it said, and is not asked to ask them again', async () => {
    const count = path.join(world.dir, 'coder-count');
    world.agents.Coder.onDispatch = steps({ ...decline, unless: NOT_ASKED, nth: { file: count, is: [1] } }, { write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED, nth: { file: count, is: [2] } });
    const { plan, spec } = await started();
    assert.equal((await plan.build(spec)).problem, null);
    await waitFor('the slice to be held for the owner', () => heldOf(events(spec))?.kind === 'owner', 60000);
    await waitFor('its record to say failed', () => record(spec)?.state === 'failed');
    assert.equal(await plan.retry(spec), null);
    await merged(spec);
    const again = builds(spec)[1];
    assert.match(again.data.brief ?? '', /^Last time you did not build this, on purpose, and said: "Not built, on purpose: the owner said no to the paid run this slice needs\." The owner has read that and asked for it to be built\. Do not ask them about it again: build it\./);
    assert.deepEqual(questions(), []);
  });

  // ---- 3. A re-plan changes the plan, and the rebuild is given it -----------------------------------------------

  test('3. while Lead is asked to re-plan a slice its slice_save changes the plan, and the build after it is given the new plan', async () => {
    // The builder changes nothing (asked twice), so Lead is asked to re-plan; given the new plan, it builds it
    world.agents.Coder.onDispatch = steps({ say: 'Nothing to change, I think.', unless: `${NOT_ASKED}|rewritten by Lead` }, { write: { path: 'a.txt', text: 'built from the new plan\n' }, only: 'rewritten by Lead', unless: NOT_ASKED });
    const { plan, spec } = await started();
    const NEW = PLAN('The parser, reading a file named on the command line');
    // (Lead's reply to Relay's request: it rewrites the plan with slice_save, as the request asks)
    const send = runtime.sessions.send.bind(runtime.sessions);
    runtime.sessions.send = ((sessionId, message) =>
      send(sessionId, /Re-plan the slice so it can be finished/.test(message.text) ? { ...message, text: `${message.text}\n\n${JSON.stringify({ steps: [{ relay: { tool: 'slice_save', args: { milestone: 'side-requests', slice: spec, plan: NEW } } }, { say: 'I narrowed the plan to a file named on the command line.' }] })}` } : message)) as typeof runtime.sessions.send;
    assert.equal((await plan.build(spec)).problem, null);
    await merged(spec);
    // The re-plan was spent on a real change: the plan in the store is Lead's new one
    assert.deepEqual(events(spec).filter((event): event is LogEvent<'replan'> => event.kind === 'replan').map((event) => event.data.step), ['asked', 'done']);
    assert.equal(slicePlanOf(repo, spec)?.outcome, 'The parser, reading a file named on the command line works.');
    // and the build after it was given it
    const rebuilt = builds(spec).find((event) => event.data.reason === 'replanned');
    assert.match(rebuilt?.data.brief ?? '', /The new plan:\n\n[\s\S]*The parser, reading a file named on the command line works\./);
    assert.equal(git('show', 'main:a.txt'), 'built from the new plan');
    // (while it was being built, before any re-plan, the plan could not be changed under its builder)
    assert.match((await plan.saveSlice({ milestone: 'side-requests', slice: spec, plan: PLAN('Something else') }, 'Lead')).problem ?? '', /^this slice is done, so its plan stays/);
  });

  // ---- 5, 6, 11, 12. A merged slice: its mark, its proof, its receipt, its tick ------------------------------------

  test('5, 6, 11, 12. a slice merged by the pipeline is ticked in its plan; its proof, receipt and roadmap_item come from its event list with no "not ruled"; a mark by hand is refused with a plain reason, and "not done" of one being built puts it back', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED });
    const { plan, spec } = await started();
    // Never built: it cannot be ticked or marked done by hand on the new core (a tick says merged)
    assert.match(plan.tick(spec, true) ?? '', /^A slice is done when Relay merges it/);
    assert.match((await plan.mark(spec, 'done', 'it looks finished to me', 'Lead')).problem ?? '', /^a slice is done when Relay merges it/);
    assert.equal(sliceOf(plan, spec)?.checked, false);
    assert.equal((await plan.build(spec)).problem, null);
    await merged(spec);
    // 12. Ticked from the record, so the plan's page says what the screens say
    await waitFor('the slice to be ticked in its plan', () => sliceOf(plan, spec)?.checked === true, 20000);
    // 6. Its proof is its event list's, on the done card and in its receipt; no per-check ruling is shown
    const slice = sliceOf(plan, spec);
    assert.match(slice?.delivered?.proof ?? '', /^tests passed · Small check: Reviewer approved · merged as [0-9a-f]{7}$/);
    // (the receipt is written as the slice ends, which may be just after it is ticked)
    const receiptFile = path.join(records, 'reports', 'slice-01-the-parser.md');
    await waitFor('the slice\'s receipt', () => fs.existsSync(receiptFile), 20000);
    const receipt = fs.readFileSync(receiptFile, 'utf8');
    assert.match(receipt, /Proof: +tests passed · Small check: Reviewer approved · merged as [0-9a-f]{7}/);
    assert.doesNotMatch(receipt, /not ruled on|not reviewed|Tries:/);
    const item = await runtime.relayActions?.item({ sessionId: 'x', agent: 'Lead', chat: 'Lead' }, { slice: spec });
    assert.doesNotMatch(item?.said ?? '', /not ruled yet/);
    assert.match(item?.said ?? '', /\nProof: tests passed · Small check: Reviewer approved/);
    // 5. Merged: marking it not done is refused, plainly; it is not reported as done
    assert.match((await plan.mark(spec, 'not_done', 'it does not work for me', 'Lead')).problem ?? '', /^It is merged, so it cannot go back to Planned/);
    assert.equal(record(spec)?.state, 'done');
  });

  test('5. "not done" of a slice being built puts it back to Planned: a real move of its pipeline, said as such, never "marked"', async () => {
    world.agents.Coder.onDispatch = steps({ ...decline, unless: NOT_ASKED });
    const { plan, spec } = await started();
    assert.equal((await plan.build(spec)).problem, null);
    await waitFor('the slice to be held for the owner', () => heldOf(events(spec))?.kind === 'owner', 60000);
    const answer = await runtime.relayActions?.mark({ sessionId: 'x', agent: 'Lead', chat: 'Lead' }, { slice: spec, as: 'not_done', reason: 'its builder found it needs a paid run first' });
    assert.equal(answer?.problem ?? null, null);
    assert.match(answer?.said ?? '', /is back to Planned: its build was stopped and its copy removed/);
    assert.equal(stateOf(events(spec)), 'planned');
    assert.equal(sliceOf(plan, spec)?.record, null);
  });

  // ---- 2. Revert offers the owner's data back -------------------------------------------------------------------

  test('2. the backup taken before a pipeline slice\'s merge is found by its id on the slice\'s event list, whatever the backup and the job were named', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' }, unless: NOT_ASKED });
    const { plan, spec } = await started();
    assert.equal((await plan.build(spec)).problem, null);
    await merged(spec);
    const at = Date.now() - 1000;
    const backups = [{ id: 'b-1', at, why: 'before "UniFi two-step TLS fingerprint pinning" reaches the product', bytes: 1 }];
    // (as v2.0.0 had it: the backup's words never match the job's, so nothing was offered)
    assert.equal(runtime.delivered(repo, spec, { met: 0, total: 0 }, { run: undefined, backups } as never)?.restore, null);
    runtime.pipeline.backedUp(record(spec)?.runId as string, { id: 'b-1', at });
    assert.deepEqual(runtime.delivered(repo, spec, { met: 0, total: 0 }, { run: undefined, backups } as never)?.restore, { id: 'b-1', at });
  });

  // ---- 7. The new core is not turned off under a slice ------------------------------------------------------------

  test('7. while a slice is between Building and Merged the engine names it as in flight (the switch-off is refused), and its merge is the new core\'s whatever the switch says', async () => {
    world.agents.Coder.onDispatch = steps({ ...decline, unless: NOT_ASKED });
    const { plan, spec } = await started();
    assert.deepEqual(runtime.coreInFlight(repo), []);
    assert.equal((await plan.build(spec)).problem, null);
    await waitFor('the slice to be held for the owner', () => heldOf(events(spec))?.kind === 'owner', 60000);
    assert.deepEqual(runtime.coreInFlight(repo), ['The parser'], 'held, it is still in flight');
    assert.equal(runtime.pipeline.ownsRun(record(spec)?.runId as string), true);
    await plan.putBack(spec);
    assert.deepEqual(runtime.coreInFlight(repo), []);
    // A put-back slice deleted: its kept row and its history go cleanly with it
    const core = (runtime as unknown as { core: { get<T>(sql: string, ...args: unknown[]): T | undefined } }).core;
    assert.ok(core.get('SELECT id FROM slices WHERE project = ? AND spec_path = ?', repo, spec), 'its row is kept while put back');
    runtime.sliceRecords.forget(repo, spec);
    assert.equal(core.get('SELECT id FROM slices WHERE project = ? AND spec_path = ?', repo, spec), undefined);
  });

  // ---- 9. A superseded copy is removed once -----------------------------------------------------------------------

  test('9. the copy of an earlier build of a merged slice is removed once, however often its record is synced meanwhile', async () => {
    world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built by $dispatch\n' }, unless: NOT_ASKED });
    // (the first build's tests fail three times, so it is held with its work in its copy; the second's pass)
    (world.commands as Commands).results = [{ code: 0 }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 1, tail: 'fails\n' }, { code: 0 }];
    const { spec } = await started();
    const worktrees = runtime.worktrees as NonNullable<Runtime['worktrees']>;
    const removed: string[] = [];
    const remove = worktrees.remove.bind(worktrees);
    worktrees.remove = (async (id: string, options?: Parameters<typeof remove>[1]) => {
      if (options?.superseded) {
        removed.push(id);
        await new Promise((resolve) => setTimeout(resolve, 200));
      }
      return remove(id, options);
    }) as typeof worktrees.remove;
    // An earlier build, held with its work in its own copy, and a later job for the same plan that is merged
    const first = await runtime.request('slice.start', { specPath: spec, cwd: repo, agentName: 'Lead' });
    assert.equal(first.ok, true);
    await waitFor('the first build to be held', () => heldOf(events(spec))?.kind === 'owner', 60000);
    const earlier = runtime.orchestration.getRun(record(spec)?.runId as string);
    const second = await runtime.request('slice.start', { specPath: spec, cwd: repo, agentName: 'Lead' });
    assert.equal(second.ok, true);
    await waitFor('the second build to be merged', () => record(spec)?.runId !== earlier?.id && record(spec)?.state === 'done', 60000);
    for (let n = 0; n < 5; n++) {
      runtime.sliceRecords.sync();
    }
    // (removed once it is: waited for, then a moment more for a second removal, which must not come)
    await waitFor('the earlier copy to be removed', () => removed.length > 0, 20000);
    await new Promise((resolve) => setTimeout(resolve, 400));
    assert.deepEqual(removed, [earlier?.worktreeId], 'the earlier copy, removed once');
  });
});

suite('The audit of v2.0.0, fixed: the rules, the tools and the agents\' words', () => {
  test('4. a project of the new core is not offered the old loop, sign-off, decision gates or evidence by hand; one on the old core still is', () => {
    // (a chat in charge, and a worker on a task: evidence_record is a worker's tool)
    const context = (newCore: boolean, dispatchId: string | null) => ({ session: () => ({ id: 's', dispatchId }), mayCoordinate: () => true, newCore: () => newCore }) as unknown as ToolContext;
    const names = (newCore: boolean) => [...new Set([null, 'd'].flatMap((dispatchId) => toolsFor(context(newCore, dispatchId), 's').map((tool) => tool.name)))];
    assert.equal(OLD_CORE_TOOLS.has('evidence_record'), true, 'a builder on the new core is not asked to record evidence nothing reads');
    assert.equal(names(true).includes('task_done'), true, 'it still ticks its plan\'s tasks');
    assert.deepEqual([...OLD_CORE_TOOLS].filter((name) => names(true).includes(name)), []);
    assert.deepEqual([...OLD_CORE_TOOLS].filter((name) => names(false).includes(name)), [...OLD_CORE_TOOLS]);
    assert.equal(names(true).includes('slice_build') && names(true).includes('ask_user'), true);
  });

  test('4. an agent file\'s old-workflow lines are put in today\'s words at start (wan-editor\'s Lead), and the rest of it is kept', () => {
    const lead = '---\nextends: Lead\n---\nFor this project (WAN Editor):\n- Delegate all work across the repo to the universal roles (`Coder`, `Reviewer`). Build and review through `review_loop_start` (passing `lanes` globs when scoping files); for non-build or parallel tasks use `run_create`, `task_create` and `worker_start` with disjoint file ownership. Relay resolves the matching Knowledge Packs for each task.\n- Paid generations are the user\'s to start.\n';
    const now = currentWorkflowWords(lead);
    assert.doesNotMatch(now, /review_loop_start/);
    assert.match(now, /Every change is a slice: write it with `slice_save` \(with `lanes` globs when it should only touch some files\) and start it with `slice_build`; Relay builds, tests, checks and merges it\. Helpers you start with `task_create` and `worker_start` only look and answer\. Relay resolves the matching Knowledge Packs for each task\./);
    assert.match(now, /- Paid generations are the user's to start\.\n$/);
    assert.equal(currentWorkflowWords(now), now, 'said once');
    const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'agents-'));
    fs.writeFileSync(path.join(dir, 'Lead.agent.md'), lead);
    fs.writeFileSync(path.join(dir, 'Coder.agent.md'), '---\nextends: Coder\n---\nUse the house style.\n');
    assert.deepEqual(correctAgentFiles(dir), ['Lead.agent.md']);
    assert.deepEqual(correctAgentFiles(dir), []);
    fs.rmSync(dir, { recursive: true, force: true });
  });

  test('13. a built-in\'s access level reaches an installed file whose front matter was edited and sets none; a level the owner chose is kept', () => {
    const shipped = '---\nname: Researcher\nmodel: gemini-4-carbon\nread-only: true\nnative-subagents: false\n---\n';
    const installed = '---\nname: Researcher\nmodel: gemini-4-argon\nnative-subagents: false\n---\n';
    assert.equal(withShippedAccess(installed, shipped), '---\nname: Researcher\nmodel: gemini-4-argon\nnative-subagents: false\nread-only: true\n---\n');
    assert.equal(withShippedAccess('---\nname: Architect\naccess: auto\n---\n', shipped), undefined);
    assert.equal(withShippedAccess(installed, '---\nname: Coder\n---\n'), undefined);
  });

  test('8. on the new core knowledge upkeep has no guard of its own: a merge that moved the folder during its reply is never blamed on it, nor offered to be undone', async () => {
    const said: { payload: { text?: string } }[] = [];
    const deps = {
      changes: { snapshot: async () => 'after', diff: async () => [{ path: 'src/merged.ts' }], restoreFile: async () => true },
      journal: { upsertItem: (item: { payload: { text?: string } }) => void said.push(item) },
      log: { warn: () => undefined, info: () => undefined },
      sealed: (folder: string) => folder === '/core',
    };
    const upkeep = new Upkeep(deps as never) as unknown as { guard(folder: string, task: { dir: string }, before: string, sessionId: string, ownCopy: boolean): Promise<void> };
    await upkeep.guard('/core', { dir: '.relay/knowledge' }, 'before', 's', false);
    assert.deepEqual(said, []);
    // (a project on the old core keeps the guard as it was)
    await upkeep.guard('/old', { dir: '.relay/knowledge' }, 'before', 's', false);
    assert.match((said[0] as { payload: { text?: string } } | undefined)?.payload.text ?? '', /undo it from this chat's changes/);
  });

  test('11. one rule for "merged": its record says done, or, with no record standing for a build, it was ticked; a job report, an approval or an agreed plan never is', () => {
    const entry = { specFile: '01-a.md', title: 'A', checked: false, depends: [], lanes: [], line: 1 };
    const receipt = { spec: 'a/01-a.md', run: 'r', verdict: 'approved', checkPassed: true, headSha: 'b', baseSha: 'a', files: ['a.txt'], stalePacks: [] } as never;
    assert.equal(deriveSliceStatus(entry, 'a/01-a.md', undefined, { receipts: [receipt], isAncestorOfMain: () => true }).status, 'draft');
    assert.equal(deriveSliceStatus(entry, 'a/01-a.md', undefined, { merged: new Set(['a/01-a.md']) }).status, 'shipped');
    assert.equal(deriveSliceStatus({ ...entry, checked: true }, 'a/01-a.md', undefined, {}).status, 'shipped');
    assert.equal(deriveSliceStatus({ ...entry, checked: true }, 'a/01-a.md', undefined, { unfinished: new Set(['a/01-a.md']) }).status, 'draft', 'a record that says not done wins over a tick');
  });
});
