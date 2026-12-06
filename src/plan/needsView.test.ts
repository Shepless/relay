import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import type { Dashboard } from '../shared/contracts/dashboard';
import type { Plan } from '../shared/contracts/plan';
import { needsOf, projectNeedsSummary, releaseWaits, slicePhase } from '../shared/needs';
import { readSettings } from '../shared/settings';
import { agentTools } from './agentTools';
import { readNeeds, type NeedsView } from './needsView';
import { createPlan, type PlanEnv } from './PlanService';
import { screenViews } from './views';

const PLAN = (what: string) => `## Outcome\n\n${what} works.\n\n## Acceptance\n\n- [ ] ${what} gives the right answer (proof: tests | id: right-answer)\n\n## Tasks\n\n- [ ] Write it\n`;

class Passing implements CommandRunner {
  async run() {
    return { code: 0, timedOut: false, tail: '' };
  }
}

type History = [string, Record<string, unknown>][];
const MERGED: History = [['state', { to: 'building' }], ['state', { to: 'testing' }], ['test', { exit: 0 }], ['state', { to: 'checking' }], ['state', { to: 'merged' }]];
const HELD: History = [['state', { to: 'building' }], ['held', { kind: 'owner', text: 'Stuck on the parser.', will: 'Relay waits for you.', tried: [] }]];

/**
 * The engine's `needs` view (M19/18): what needs the owner read from a small plan and a small Dashboard gives the same
 * as the full Roadmap and Dashboard, and builds neither.
 */
suite('The needs view: what needs the owner, without the Roadmap or the Dashboard', function () {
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

  /** A turn of the owner's in a chat, ended with its agent's reply. */
  const reply = (sessionId: string, said: string) => {
    const turn = runtime.journal.createTurn({ sessionId, source: 'user' });
    assert.ok(turn.ok);
    runtime.journal.upsertItem({ sessionId, turnId: turn.value.id, kind: 'assistant_message', payload: { text: said } });
    runtime.journal.setTurnState(turn.value.id, 'running');
    runtime.journal.setTurnState(turn.value.id, 'ended');
  };
  const chat = (agentName: string, said?: string) => {
    const session = runtime.journal.createSession({ agentName, runnerKind: 'test', cwd: repo });
    if (said) {
      reply(session.id, said);
    }
    return session.id;
  };
  const question = (sessionId: string, id: string, own = false, state = 'open') => runtime.journal.upsertItem({ sessionId, itemId: id, kind: 'question', payload: { questionId: id, title: `Which way, ${id}?`, state, options: [{ id: 'a', label: 'A' }], ...(own ? { origin: 'runtime' } : {}) } });

  /** A slice built by a job of its own, with its history as the pipeline wrote it. */
  const slice = async (plan: ReturnType<typeof createPlan>, milestone: string, i: number, history: History) => {
    const saved = await plan.saveSlice({ milestone, title: `Slice ${i}`, plan: PLAN(`Slice ${i}`), lanes: [`s${i}.txt`] }, 'Lead');
    assert.equal(saved.problem, null);
    const id = `slice-${i}`;
    const run = runtime.orchestration.createRun({ id: `r-${id}`, objective: id, coordinatorSessionId: chat('Lead', `Lead on ${id}`) });
    runtime.orchestration.createTask({ runId: run.id, title: id, spec: '', role: 'build' });
    const done = history.at(-1)?.[1].to === 'merged';
    runtime.core.run('INSERT INTO slices (id, project, spec_path, state, run_id, created_at, updated_at) VALUES (?, ?, ?, ?, ?, ?, ?)', id, repo, saved.specPath as string, done ? 'done' : 'building', `r-${id}`, i, i);
    for (const [kind, data] of [['begun', { runId: `r-${id}`, title: id, builder: 'Coder', spec: '', specPath: saved.specPath, lanes: [], reviewers: [] }] as History[number], ...history]) {
      world.time += 1000;
      runtime.pipeline.log.add(id, kind as never, data as never);
    }
  };

  /** A project where each thing that can need the owner does, beside chats that need nothing. */
  const project = async () => {
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    const plan = createPlan(env(repo), runtime, () => undefined);
    assert.equal(plan.movePlan()?.state, 'moved');
    const tools = agentTools(runtime, plan, () => repo, undefined, undefined, async () => null);
    const who = { sessionId: 's', agent: 'Lead', chat: 'Project' };
    assert.equal((await tools.saveMilestone(who, { title: 'Shipped' })).problem, null);
    assert.equal((await tools.saveMilestone(who, { title: 'Stuck' })).problem, null);
    const [shipped, stuck] = plan.get().milestones.map((milestone) => milestone.id);
    // (a milestone whose every slice is merged, its release ready for the owner's go; a slice that waits on them)
    await slice(plan, shipped, 0, MERGED);
    runtime.core.run("INSERT INTO releases (id, project, milestone, title, state, created_at, updated_at) VALUES ('rel-1', ?, ?, 'Shipped', 'ready', 1, 1)", repo, shipped);
    await slice(plan, stuck, 1, HELD);
    // (an open question; several of one agent's own at once, a deck; a chat a usage limit stopped)
    question(chat('Researcher'), 'q-1');
    const deck = chat('Designer');
    question(deck, 'q-2', true);
    question(deck, 'q-3', true);
    const limited = chat('Coder', 'Half way.');
    const turnId = runtime.journal.listTurns(limited).at(-1)?.id as string;
    runtime.journal.setRunnerInfo(limited, { runner: { limited: { turnId, at: world.time } } });
    runtime.journal.setSessionState(limited, 'interrupted');
    runtime.usage.note('test', [{ label: 'Weekly limit', usedPercent: 100, resetsAt: world.time + 3_600_000 }], { full: true });
    // (the project's own chat, where Lead replied and asks something; and a plain chat where Lead replied and asks nothing)
    const own = runtime.projectChats.ensure(repo);
    assert.ok(own.ok);
    reply(own.value.id, 'Done: the parser is in.');
    question(own.value.id, 'q-4');
    chat('Lead', 'Done: the tests are in.');
    world.time += 60_000;
    return { plan, own: own.value.id };
  };

  const full = async (plan: ReturnType<typeof createPlan>): Promise<{ plan: Plan; dashboard: Dashboard }> => {
    const answer = await runtime.request('dashboard.get', {});
    assert.ok(answer.ok);
    return { plan: plan.get(), dashboard: answer.value };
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

  test('what needs the owner, every slice\'s phase and every milestone\'s release are the same from the needs view as from the full Roadmap and Dashboard', async () => {
    const { plan, own } = await project();
    const whole = await full(plan);
    const small = readNeeds(runtime, plan, undefined);
    const needs = needsOf(whole.plan, whole.dashboard);
    // (the fixture has each kind: a slice that failed, a release, a usage limit, a question and a deck)
    assert.deepEqual(new Set(needs.map((need) => need.why)), new Set(['failed', 'release', 'limit', 'answer']));
    assert.ok(needs.some((need) => need.deck?.length === 2), 'no deck');
    assert.deepEqual(needsOf(small.plan, small.dashboard), needs);
    assert.deepEqual(projectNeedsSummary(small.plan, small.dashboard), projectNeedsSummary(whole.plan, whole.dashboard));
    assert.equal(projectNeedsSummary(small.plan, small.dashboard).asks.length, 1);
    const standing = (one: Plan) => one.milestones.map((milestone) => [milestone.id, milestone.title, releaseWaits(milestone), milestone.release, milestone.slices.map((each) => [each.specPath, each.title, slicePhase(each), each.chatId, each.sessionId])]);
    assert.deepEqual(standing(small.plan), standing(whole.plan));
    // (the project's own chat, whose reply the "Lead replied" notice reads, is the same Work row in both: asking
    // something, and once its question is answered, a plain reply)
    const projectRows = (dashboard: Dashboard) => [...dashboard.now, ...dashboard.yourTurn, ...dashboard.recent].filter((work) => dashboard.projectChats?.includes(work.sessionId));
    for (const asks of [true, false]) {
      const [wholeRows, smallRows] = asks ? [projectRows(whole.dashboard), projectRows(small.dashboard)] : (question(own, 'q-4', false, 'answered'), [projectRows((await full(plan)).dashboard), projectRows(readNeeds(runtime, plan, undefined).dashboard)]);
      assert.equal(wholeRows.length, 1);
      assert.ok(wholeRows[0].lastCompletedTurnId, 'Lead\'s reply is not on the project\'s chat');
      assert.deepEqual(smallRows, wholeRows);
    }
  });

  test('the engine\'s needs view is made without the full Roadmap, the full Dashboard, or what only they read', async () => {
    const { plan } = await project();
    const asked: string[] = [];
    const request = runtime.request.bind(runtime);
    runtime.request = ((name: string, params: unknown) => (asked.push(name), request(name as never, params))) as typeof runtime.request;
    // (what only the full Roadmap reads: the plan's own maker, the project's build state, every slice's token totals and
    // work chat (`viewed`), and its checks, tasks, evidence, revisions and done cards (`ofProject`))
    const records = runtime.sliceRecords;
    const kept = { get: plan.get, view: runtime.newCore.view, viewed: records.viewed, ofProject: records.ofProject, tokensOf: records.efficiency.tokensOf };
    plan.get = () => assert.fail('the full Roadmap was built');
    runtime.newCore.view = () => assert.fail('the project\'s build state was read');
    records.viewed = () => assert.fail('every slice\'s full view was read');
    records.ofProject = () => assert.fail('every slice\'s checks, tasks, evidence and revisions were read');
    records.efficiency.tokensOf = () => assert.fail('token totals were read');
    const screens: string[] = [];
    const views = screenViews({ runtime, handler: (name) => (screens.push(name), undefined), needs: () => readNeeds(runtime, plan, undefined) });
    const small = await new Promise<NeedsView>((resolve) => views.watch('needs', (message) => 'value' in message && resolve(message.value as NeedsView)));
    Object.assign(plan, { get: kept.get });
    Object.assign(runtime.newCore, { view: kept.view });
    Object.assign(records, { viewed: kept.viewed, ofProject: kept.ofProject });
    Object.assign(records.efficiency, { tokensOf: kept.tokensOf });
    assert.deepEqual(asked, []);
    assert.deepEqual(screens, []);
    // (made again on a change to what it is read from, and not on one to what it is not)
    const real = globalThis.setTimeout;
    const held: unknown[] = [];
    globalThis.setTimeout = ((fn: () => void) => (held.push(fn), {})) as unknown as typeof setTimeout;
    try {
      views.changed({ table: 'checks' });
      assert.equal(held.length, 0);
      views.changed({ table: 'usage_limits' });
      assert.equal(held.length, 1);
    } finally {
      globalThis.setTimeout = real;
      views.dispose();
    }
    // (every slice, with only where it stands; and the chats that ask nothing, Lead's plain reply outside the project's
    // chat and each slice's job, are not read)
    const slices = small.plan.milestones.flatMap((milestone) => milestone.slices);
    assert.equal(slices.length, 2);
    assert.ok(slices.every((slice) => slice.record && slice.checks === undefined && slice.tasks === undefined && slice.record.tokens === undefined && !slice.record.workChat));
    const whole = await full(plan);
    const chats = (dashboard: Dashboard) => [...dashboard.now, ...dashboard.yourTurn, ...dashboard.recent].length;
    assert.ok(chats(small.dashboard) < chats(whole.dashboard), `${chats(small.dashboard)} chats read of ${chats(whole.dashboard)}`);
  });
});
