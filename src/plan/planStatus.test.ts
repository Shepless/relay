import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import type { Plan, PlanSlice } from '../shared/contracts/plan';
import { milestoneProgress, milestoneStanding, slicePhase } from '../shared/needs';
import { canStartNow, planProgress, planStatusText, sliceStands } from '../shared/planStatus';
import { readSettings } from '../shared/settings';
import { agentTools } from './agentTools';
import { createPlan, type PlanEnv } from './PlanService';
import { slicePlanOf } from './runtimeDeps';

async function waitFor(what: string, check: () => boolean, ms = 60000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const steps = (...list: Record<string, unknown>[]) => list;
const PLAN = (what: string) => `## Outcome\n\n${what} works.\n\n## Acceptance\n\n- [ ] ${what} gives the right answer (proof: tests | id: right-answer)\n\n## Tasks\n\n- [ ] Write it\n`;

/** The project's commands, scripted: everything passes, except in a copy that holds `broken.txt` (a slice whose tests fail). */
class Commands implements CommandRunner {
  async run(input: { cwd: string }) {
    const broken = fs.existsSync(path.join(input.cwd, 'broken.txt'));
    return { code: broken ? 1 : 0, timedOut: false, tail: broken ? '1 failing' : '' };
  }
}

/**
 * The roadmap as agents are told it (the owner, 2026-11-30: `roadmap_status` said "0/72 done" and offered merged
 * slices to start, while the Board and `roadmap_item` had them Done). It is written from the plan the screens are
 * drawn from: here, on a project on the new core with its plan in the store, the tool's text, `roadmap_item` and the
 * plan view must agree slice by slice and on every count.
 */
suite('The roadmap as agents are told it: the same as the Board and roadmap_item, from the one plan', function () {
  this.timeout(180000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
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

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    world.commands = new Commands();
    world.slicePlan = slicePlanOf as typeof world.slicePlan;
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'owner@example.test'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Owner'], { cwd: repo });
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
    world.agents.Reviewer = { onDispatch: steps({ relay: { tool: 'verdict', args: { verdict: 'approve' } } }) };
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useStoredPlans(undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('merged, failed, being built and planned slices: the tool says of each what its record says, counts what is merged, and offers only planned slices whose needs are merged', async () => {
    // The builder writes a file of its own for each slice; the slow one is still at it when the roadmap is read
    world.agents.Coder.onDispatch = steps(
      { write: { path: 'parser.txt', text: 'built\n' }, only: 'The parser', unless: 'what it does now' },
      { write: { path: 'broken.txt', text: 'built\n' }, only: 'The printer', unless: 'what it does now' },
      { wait: 600000, only: 'The slow one' },
    );
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    const plan = createPlan(env(repo), runtime, () => undefined);
    assert.equal(plan.movePlan()?.state, 'moved');
    const tools = agentTools(runtime, plan, () => repo, undefined, undefined, async () => null);
    const who = { sessionId: 's', agent: 'Lead', chat: 'Project' };
    assert.equal((await tools.saveMilestone(who, { title: 'First things' })).problem, null);
    const id = plan.get().milestones[0].id;
    const add = async (title: string, depends: string[] = []) => {
      const saved = await plan.saveSlice({ milestone: id, title, plan: PLAN(title), depends, lanes: [`${title.toLowerCase().replace(/\W+/g, '-')}.txt`] }, 'Lead');
      assert.equal(saved.problem, null, `${title}: ${saved.problem}`);
      return saved.specPath as string;
    };
    const file = (specPath: string) => specPath.split('/').pop() as string;
    const parser = await add('The parser');
    const printer = await add('The printer');
    const slow = await add('The slow one');
    const reader = await add('The reader', [file(parser)]);
    const later = await add('The later one', [file(slow)]);
    const waiting = await add('The waiting one', [file(printer)]);
    const queued = await add('The queued one', [file(slow)]);
    const state = (specPath: string) => runtime.sliceRecords.get(repo, specPath)?.state;

    // One is built and merged; one fails (its tests never pass); one is being built; one is queued
    assert.equal((await plan.build(parser)).problem, null);
    await waitFor('the parser to be merged', () => state(parser) === 'done');
    assert.equal((await plan.build(printer)).problem, null);
    await waitFor('the printer to have failed', () => state(printer) === 'failed');
    assert.equal((await plan.build(slow)).problem, null);
    await waitFor('the slow one to be building', () => state(slow) === 'building');
    assert.deepEqual(await plan.buildWhenReady(queued), { problem: null, queued: true });

    const view: Plan = plan.get();
    const slices = view.milestones.flatMap((milestone) => milestone.slices);
    const slice = (specPath: string) => slices.find((one) => one.specPath === specPath) as PlanSlice;
    // What the screens are drawn from: one merged, one failed, one being built, four planned (one of them queued)
    assert.deepEqual(
      [parser, printer, slow, reader, later, waiting, queued].map((spec) => slicePhase(slice(spec))),
      ['done', 'failed', 'build', 'plan', 'plan', 'plan', 'plan'],
    );

    // 1. The tool's text is the plan service's, set as the engine's one roadmap text; a fresh start reads the same
    const text = runtime.roadmapText?.(repo) as string;
    assert.equal(text, plan.statusText());
    assert.ok(text.startsWith(planStatusText(view, true)));
    assert.equal(runtime.roadmapText?.(path.join(repo, 'elsewhere')), undefined, 'only the host\'s own project');

    // 2. Slice by slice: the line in the tool's text is the line roadmap_item says and the line the screens show
    for (const one of slices) {
      const stands = sliceStands(one);
      assert.ok(stands.startsWith(one.line as string), `${one.title}: ${stands}`);
      const line = text.split('\n').find((candidate) => candidate.startsWith(`- \`${one.specPath}\` — `)) as string;
      assert.ok(line.startsWith(`- \`${one.specPath}\` — ${one.title}: ${stands}`), line);
      const item = (await tools.item(who, { slice: one.specPath })).said as string;
      assert.ok(item.includes(`\nStands: ${stands}\n`), `${one.title}: roadmap_item says\n${item.slice(0, 300)}`);
    }
    assert.match(text, new RegExp(`- \`${parser}\` — The parser: Done · merged into main as [0-9a-f]{7}`));
    assert.match(text, new RegExp(`- \`${printer}\` — The printer: Failed · `));
    assert.match(text, new RegExp(`- \`${slow}\` — The slow one: Build`));
    assert.match(text, new RegExp(`- \`${reader}\` — The reader: Plan · ready to build; needs: ${file(parser)}`));
    assert.match(text, new RegExp(`- \`${waiting}\` — The waiting one: Plan · waits for The printer; needs: ${file(printer)}`), 'a failed slice is not in: what needs it waits');
    assert.match(text, new RegExp(`- \`${queued}\` — The queued one: Plan · waits for The slow one · queued: Relay starts it by itself as soon as it can`));

    // 3. The counts: what is merged, and nothing else; the milestone's own word
    assert.deepEqual([planProgress(view), [view.done, view.total]], [{ done: 1, total: 7 }, [1, 7]]);
    assert.ok(text.includes('\n1/7 slices done (done means merged into the project).\n'));
    const milestone = view.milestones[0];
    assert.deepEqual([milestoneProgress(milestone).done, milestone.done, milestone.status, milestoneStanding(milestone).word], [1, 1, 'Being built', 'Being built']);
    assert.ok(text.includes(`\n## ${id}: First things [${milestone.status}]\n\n1/7 slices done.\n`), text);
    const whole = (await tools.item(who, { milestone: id })).said as string;
    assert.ok(whole.includes(`Stands: ${milestone.status} (1 of 7 slices done)`), whole.slice(0, 200));

    // 4. "Can start now": only planned slices whose needs are merged. Never a done, failed, building or queued one,
    // and never one that needs a slice that is not merged
    assert.deepEqual(canStartNow(milestone).map((one) => one.specPath), [reader]);
    assert.ok(text.includes(`\nCan start now: \`${reader}\`\n`), text);
    // (and it is what Build accepts: the one it offers starts, one it does not offer waits)
    assert.equal((await plan.build(later)).waits, true);

    // 5. Nothing of the old model: no icons, no "verified or shipped", no "ready"/"blocked" marks, and, for a plan in
    // the store, no pointing at plan files or a "Plan tab"
    assert.doesNotMatch(text, /[○◐△▶✓●]|verified or shipped|; ready|; blocked|\bagreed\b|\bdrifted\b|Plan tab|Recent run receipts/);
    assert.doesNotMatch(text.split('## How to write')[0], /\.relay\/roadmap\.md|roadmap\.md`/);
    assert.match(text, /This project's plan is kept in Relay's own store\. Change it only with the tools/);
    await plan.stopSlice(slow);
  });

  test('a plan kept as files reads the same way: a ticked slice with no record is done, and one that only needs it can start', () => {
    const slice = (file: string, extra: Partial<PlanSlice> = {}): PlanSlice => ({ specPath: `.relay/milestones/v1/${file}`, specFile: file, title: file, hasSpec: true, step: 1, needs: [], unlocks: [], status: 'draft', checked: false, blockedOn: [], acceptance: { total: 1 }, report: null, landing: null, noTests: false, runId: null, sessionId: null, ...extra });
    const first = slice('01-a.md', { checked: true, line: 'Done' });
    const second = slice('02-b.md', { needs: [first.specPath], line: 'Plan · ready to build' });
    const third = slice('03-c.md', { needs: [second.specPath], blockedOn: ['02-b.md'], line: 'Plan · waits for 02-b.md' });
    const unwritten = slice('04-d.md', { hasSpec: false, line: 'Plan · its spec is not written yet' });
    const plan: Plan = { title: 'Calc', hasRoadmap: true, hasProject: true, planning: null, parallel: true, limit: 3, check: null, news: [], recent: [], problems: [], total: 4, done: 1, milestones: [{ id: 'v1', title: 'One', status: 'In progress', tone: 'working', hint: '', summary: [], roadmapPath: 'r.md', total: 4, done: 1, canPlan: false, ready: [], serial: false, next: null, planning: null, slices: [first, second, third, unwritten], record: null }, { id: 'v2', title: 'Two', status: 'Up next', tone: 'idle', hint: '', summary: [], roadmapPath: null, total: 0, done: 0, canPlan: true, ready: [], serial: false, next: null, planning: null, slices: [], record: null }] };
    assert.equal(
      planStatusText(plan, false),
      [
        '# Calc',
        '',
        '1/4 slices done (done means merged into the project).',
        '',
        '## v1: One [In progress]',
        '',
        '1/4 slices done.',
        '',
        '- `.relay/milestones/v1/01-a.md` — 01-a.md: Done',
        '- `.relay/milestones/v1/02-b.md` — 02-b.md: Plan · ready to build; needs: 01-a.md',
        '- `.relay/milestones/v1/03-c.md` — 03-c.md: Plan · waits for 02-b.md; needs: 02-b.md',
        '- `.relay/milestones/v1/04-d.md` — 04-d.md: Plan · its spec is not written yet',
        '',
        'Can start now: `.relay/milestones/v1/02-b.md`',
        '',
        '## v2: Two [Up next]',
        '',
        '_No slices yet. They are added with slice_save when the user wants it planned._',
      ].join('\n'),
    );
    assert.equal(planStatusText({ ...plan, hasRoadmap: false, milestones: [] }, true), 'This project has no roadmap yet: milestone_save adds a milestone, slice_save a slice.');
  });
});
