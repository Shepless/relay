import * as assert from 'assert';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { loadWorkspaceRoadmap } from '../roadmap/Roadmap';
import { useRecordsRoot } from '../runtime/records';

const loadIds = (root: string) => loadWorkspaceRoadmap(root).milestones.map((m) => m.id);
import { Runtime } from '../runtime/Runtime';
import { readSettings } from '../shared/settings';
import { createPlan, type PlanEnv } from './PlanService';
import { planRequests } from './planRequests';
import { agentTools } from './agentTools';

function write(file: string, text: string): void {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, text);
}

/** A roadmap with one milestone and one slice, written into `records`. */
function roadmapIn(records: string): void {
  write(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First\n- Status: active\n- Purpose: try it\n');
  write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First\nmilestone: m1\n---\n\n- [ ] 01-a.md — Add numbers\n');
  write(path.join(records, 'milestones', 'm1', '01-a.md'), '---\ntitle: Add numbers\nmilestone: m1\nslice: 1\n---\n\n## Outcome\nIt adds.\n\n## Acceptance\n- [ ] 2 + 3 shows 5 (proof: tests)\n\n## Tasks\n- [ ] Add it\n');
}

/** What each plan made in a test said to stop when it is done with. */
const stops: (() => void)[] = [];

function env(root: string, answers: { confirm?: boolean } = {}): PlanEnv & { asked: string[] } {
  const state = new Map<string, unknown>();
  const asked: string[] = [];
  return {
    asked,
    root: () => root,
    watchRecords: () => () => undefined,
    state: { get: (key) => state.get(key) as never, set: (key, value) => void state.set(key, value) },
    settings: readSettings(() => undefined),
    leadAgent: () => 'Lead',
    openChat: () => undefined,
    openToRead: async () => undefined,
    ask: async () => undefined,
    confirm: async (question) => (asked.push(question.message), answers.confirm ?? false),
    openExternal: async () => undefined,
    showText: async () => undefined,
    onDispose: (stop) => void stops.push(stop),
  };
}

suite('The plan, wherever Relay runs', () => {
  let tmp: string;
  let runtime: Runtime;
  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-plan-')));
    execFileSync('git', ['init', '-q', '-b', 'main', path.join(tmp, 'project')]);
    runtime = new Runtime({ storePath: path.join(tmp, 'relay.db') });
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    useRecordsRoot((project) => path.join(project, '.relay'));
    await runtime.shutdown();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  const milestonesOf = async (root: string, planEnv: PlanEnv) => {
    const handlers = planRequests(createPlan(planEnv, runtime, () => undefined), { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    const plan = (await handlers['host.plan.get']()) as { milestones?: { id: string; slices: { specPath: string; title: string }[] }[] };
    return (plan.milestones ?? []).map((m) => [m.id, m.slices.map((s) => [s.specPath, s.title])]);
  };

  test('in the extension the plan is read from the project’s own .relay/', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    assert.deepStrictEqual(await milestonesOf(root, env(root)), [['m1', [['.relay/milestones/m1/01-a.md', 'Add numbers']]]]);
  });

  test('a project with no tests is offered, once, to have them set up: Add it saves a Side Request; Not now is never asked again', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    const plan = createPlan(env(root), runtime, () => undefined);
    const handlers = planRequests(plan, { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    const offered = async () => ((await handlers['host.plan.get']()) as { offerTests?: boolean }).offerTests;
    assert.strictEqual(await offered(), true);
    assert.deepStrictEqual(await handlers['host.plan.setUpTests']({ answer: 'add' }), { problem: null });
    assert.strictEqual(await offered(), false);
    assert.ok(loadWorkspaceRoadmap(root).milestones.some((m) => m.slices.some((slice) => slice.title === 'Set up tests for this project')));
    // (in another project, Not now: never offered again)
    const other = path.join(tmp, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other]);
    roadmapIn(path.join(other, '.relay'));
    const otherHandlers = planRequests(createPlan(env(other), runtime, () => undefined), { runtime, root: () => other, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    assert.deepStrictEqual(await otherHandlers['host.plan.setUpTests']({ answer: 'not_now' }), { problem: null });
    assert.strictEqual(((await otherHandlers['host.plan.get']()) as { offerTests?: boolean }).offerTests, false);
    assert.ok(!loadWorkspaceRoadmap(other).milestones.some((m) => m.slices.some((slice) => slice.title === 'Set up tests for this project')));
  });

  test('on the new core the plan says why nothing builds, refuses a build in the same words, and offers the slice that puts it right; with no tests it offers to have them set up', async () => {
    const root = path.join(tmp, 'project');
    const records = path.join(tmp, 'records');
    useRecordsRoot((project) => (project === root ? records : path.join(project, '.relay')));
    roadmapIn(records);
    write(path.join(root, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node --test' } }));
    execFileSync('git', ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', 'add', '-A'], { cwd: root });
    execFileSync('git', ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', 'commit', '-q', '-m', 'start'], { cwd: root });
    await runtime.shutdown();
    let passes = false;
    runtime = new Runtime({ storePath: path.join(tmp, 'core.db'), worktreesHome: path.join(tmp, 'copies'), commands: { run: async () => ({ code: passes ? 0 : 1, timedOut: false, tail: passes ? '' : '1 failing\n' }) } });
    const plan = createPlan(env(root), runtime, () => undefined);
    const handlers = planRequests(plan, { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    const view = async () => (await handlers['host.plan.get']()) as import('../shared/contracts/plan').Plan;
    assert.strictEqual((await view()).core, undefined, 'off: the plan says nothing of it');
    assert.deepStrictEqual(await handlers['host.plan.baseline']({ do: 'run' }), { problem: 'Relay\'s new core is not on for this project.' });

    await runtime.newCore.set(root, true);
    await runtime.newCore.settled();
    const core = (await view()).core;
    assert.strictEqual(core?.on, true);
    assert.strictEqual(core?.main, 'main');
    assert.strictEqual(core?.baseline?.state, 'failed');
    assert.deepStrictEqual(core?.need, { kind: 'set-up', text: 'Nothing is built in this project until it can be installed and tested in a fresh copy of it.', missing: ['Its tests do not pass in a fresh copy: `npm test` ended with exit code 1 on the project as it is, before any slice.'], output: '1 failing\n', working: false });
    const spec = '.relay/milestones/m1/01-a.md';
    assert.deepStrictEqual(await plan.build(spec), { problem: `${core?.need?.text} ${core?.need?.missing[0]}`, waits: true });
    assert.strictEqual(runtime.orchestration.listRuns().length, 0);

    // The slice that puts it right: in Side Requests, with what is missing and the output, and let through
    assert.deepStrictEqual(await handlers['host.plan.baseline']({ do: 'fix' }), { problem: null });
    const fix = loadWorkspaceRoadmap(root).milestones.flatMap((m) => m.slices).find((slice) => slice.title === 'Make the project install and pass its tests in a fresh copy');
    assert.ok(fix);
    assert.match(fs.readFileSync(path.join(records, fix.specPath.replace(/^\.relay\//, '')), 'utf8'), /Its tests do not pass in a fresh copy: `npm test` ended with exit code 1[\s\S]*What Relay ran: `npm test`[\s\S]*1 failing/);
    assert.strictEqual(runtime.newCore.holds(root, fix.specPath), undefined);
    assert.notStrictEqual(runtime.newCore.holds(root, spec), undefined);

    // Run again once it is right: nothing is missing, and builds are no longer refused for it
    passes = true;
    assert.deepStrictEqual(await handlers['host.plan.baseline']({ do: 'run' }), { problem: null });
    await runtime.newCore.settled();
    assert.strictEqual((await view()).core?.need, null);
    assert.strictEqual((await view()).core?.baseline?.state, 'passed');
    assert.strictEqual((await view()).offerTests, false, 'it has tests');
    assert.strictEqual(runtime.newCore.holds(root, spec), undefined);
    assert.deepStrictEqual(await handlers['host.plan.baseline']({ do: 'fix' }), { problem: 'Nothing is missing: the project installs and its tests run in a fresh copy.' });

    // A project with no tests: its baseline is "installs and has no tests", and the one-time offer is made from that
    const other = path.join(tmp, 'other');
    execFileSync('git', ['init', '-q', '-b', 'main', other]);
    write(path.join(other, 'notes.md'), '# Notes\n');
    execFileSync('git', ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', 'add', '-A'], { cwd: other });
    execFileSync('git', ['-c', 'user.name=Owner', '-c', 'user.email=owner@example.test', 'commit', '-q', '-m', 'start'], { cwd: other });
    roadmapIn(path.join(other, '.relay'));
    const otherHandlers = planRequests(createPlan(env(other), runtime, () => undefined), { runtime, root: () => other, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    await runtime.newCore.set(other, true);
    await runtime.newCore.settled();
    const told = (await otherHandlers['host.plan.get']()) as import('../shared/contracts/plan').Plan;
    assert.strictEqual(told.core?.baseline?.state, 'no_tests');
    assert.strictEqual(told.core?.need, null);
    assert.strictEqual(told.offerTests, true);
  });

  test('a milestone\'s short tag is given once and kept: adding one before others changes no tag, and a removed one\'s number is not given again', async () => {
    const root = path.join(tmp, 'project');
    const heading = (id: string) => `## ${id}: The ${id} work\n- Status: scoped\n- Purpose: try it\n`;
    const roadmap = (...ids: string[]) => write(path.join(root, '.relay', 'roadmap.md'), `# Roadmap\n\n${ids.map(heading).join('\n')}`);
    // (a plan made new each time, so nothing read earlier is kept: what stays the same is the store's)
    const tags = async () => {
      const handlers = planRequests(createPlan(env(root), runtime, () => undefined), { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
      return ((await handlers['host.plan.get']()) as { milestones: { id: string; tag?: string }[] }).milestones.map((m) => [m.id, m.tag]);
    };
    // A project seen for the first time: numbered in its roadmap's order; Side Requests is Side and takes no number
    roadmap('side-requests', 'foundation-and-scrapbook', 'character-studio-3d', 'pose-studio-stencils');
    assert.deepStrictEqual(await tags(), [['side-requests', 'Side'], ['foundation-and-scrapbook', 'M1'], ['character-studio-3d', 'M2'], ['pose-studio-stencils', 'M3']]);
    // One put in second: it takes the next number, and every other keeps its own
    roadmap('side-requests', 'foundation-and-scrapbook', 'a-new-one-put-in-second', 'character-studio-3d', 'pose-studio-stencils');
    assert.deepStrictEqual(await tags(), [['side-requests', 'Side'], ['foundation-and-scrapbook', 'M1'], ['a-new-one-put-in-second', 'M4'], ['character-studio-3d', 'M2'], ['pose-studio-stencils', 'M3']]);
    // Put in another order: the same tags
    roadmap('pose-studio-stencils', 'a-new-one-put-in-second', 'foundation-and-scrapbook', 'character-studio-3d');
    assert.deepStrictEqual(await tags(), [['pose-studio-stencils', 'M3'], ['a-new-one-put-in-second', 'M4'], ['foundation-and-scrapbook', 'M1'], ['character-studio-3d', 'M2']]);
    // One removed: its number is not given to the next new one; put back, it is what it was
    roadmap('foundation-and-scrapbook', 'character-studio-3d');
    assert.deepStrictEqual(await tags(), [['foundation-and-scrapbook', 'M1'], ['character-studio-3d', 'M2']]);
    roadmap('foundation-and-scrapbook', 'character-studio-3d', 'voices');
    assert.deepStrictEqual(await tags(), [['foundation-and-scrapbook', 'M1'], ['character-studio-3d', 'M2'], ['voices', 'M5']]);
    roadmap('pose-studio-stencils', 'voices');
    assert.deepStrictEqual(await tags(), [['pose-studio-stencils', 'M3'], ['voices', 'M5']]);
    // A project whose ids are short tags already shows them as they are, and a new number skips those taken
    const other = path.join(tmp, 'other');
    write(path.join(other, '.relay', 'roadmap.md'), `# Roadmap\n\n${['long-one-first', 'M1', 'M2', 'm7', 'long-one-last'].map(heading).join('\n')}`);
    const otherHandlers = planRequests(createPlan(env(other), runtime, () => undefined), { runtime, root: () => other, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    assert.deepStrictEqual(((await otherHandlers['host.plan.get']()) as { milestones: { id: string; tag?: string }[] }).milestones.map((m) => [m.id, m.tag]), [['long-one-first', 'M8'], ['M1', 'M1'], ['M2', 'M2'], ['m7', 'm7'], ['long-one-last', 'M9']]);
  });

  test('a slice not built yet has the size of its check from its plan\'s lanes, by riskOf, the rule its build uses', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    const records = path.join(root, '.relay', 'milestones', 'm1');
    fs.appendFileSync(path.join(records, 'roadmap.md'), '- [ ] 02-b.md — Dark mode (lanes: src/styles/**)\n- [ ] 03-c.md — Sign in (lanes: src/auth/**)\n');
    write(path.join(records, '02-b.md'), '---\ntitle: Dark mode\nmilestone: m1\nslice: 2\n---\n\n## Outcome\nIt is dark.\n');
    write(path.join(records, '03-c.md'), '---\ntitle: Sign in\nmilestone: m1\nslice: 3\n---\n\n## Outcome\nOne signs in.\n');
    write(path.join(root, 'package.json'), JSON.stringify({ scripts: { test: 'node --test' } }));
    const handlers = planRequests(createPlan(env(root), runtime, () => undefined), { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    const plan = (await handlers['host.plan.get']()) as { milestones: { slices: { title: string; checkSize?: string | null }[] }[] };
    assert.deepStrictEqual(plan.milestones[0].slices.map((slice) => [slice.title, slice.checkSize]), [['Add numbers', 'small'], ['Dark mode', 'ui'], ['Sign in', 'risky']]);
  });

  test('in the app the same plan is read from the records outside the project, with the same names', async () => {
    const root = path.join(tmp, 'project');
    const records = path.join(tmp, 'records');
    roadmapIn(records);
    useRecordsRoot((project) => (project === root ? records : path.join(project, '.relay')));
    assert.deepStrictEqual(await milestonesOf(root, env(root)), [['m1', [['.relay/milestones/m1/01-a.md', 'Add numbers']]]]);
  });

  test('deleting a slice asks the owner through wherever Relay runs, and does nothing unless they say so', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    const spec = path.join(root, '.relay', 'milestones', 'm1', '01-a.md');
    const no = env(root, { confirm: false });
    const handlers = planRequests(createPlan(no, runtime, () => undefined), { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    assert.deepStrictEqual(await handlers['host.plan.deleteSlice']({ specPath: '.relay/milestones/m1/01-a.md' }), { problem: null });
    assert.deepStrictEqual(no.asked, ['Delete the slice "Add numbers"?']);
    assert.strictEqual(fs.existsSync(spec), true, 'not confirmed: kept');
    const yes = env(root, { confirm: true });
    const again = planRequests(createPlan(yes, runtime, () => undefined), { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    assert.deepStrictEqual(await again['host.plan.deleteSlice']({ specPath: '.relay/milestones/m1/01-a.md' }), { problem: null });
    assert.strictEqual(fs.existsSync(spec), false, 'confirmed: its plan file is gone');
  });

  test('in the app an agent’s new milestone and slice are written to the records outside the project, and the plan shows them', async () => {
    const root = path.join(tmp, 'project');
    const records = path.join(tmp, 'records');
    roadmapIn(records);
    useRecordsRoot((project) => (project === root ? records : path.join(project, '.relay')));
    const planEnv = env(root);
    const plan = createPlan(planEnv, runtime, () => undefined);
    const tools = agentTools(runtime, plan, () => root, undefined, undefined, async () => null);
    const who = { sessionId: 's1', agent: 'Lead', chat: 'Plan' };
    const milestone = await tools.saveMilestone(who, { title: 'Second', purpose: 'more' });
    assert.strictEqual(milestone.problem, null, String(milestone.problem));
    const id = loadIds(root).find((candidate) => candidate !== 'm1') as string;
    const slice = await tools.saveSlice(who, { milestone: id, title: 'Multiply', plan: '## Outcome\n2 × 3 shows 6.\n\n## Acceptance\n- [ ] 2 × 3 shows 6 (proof: tests)\n\n## Tasks\n- [ ] Multiply\n' });
    assert.strictEqual(slice.problem, null, String(slice.problem));
    assert.strictEqual(fs.existsSync(path.join(root, '.relay')), false, 'nothing written into the project');
    assert.ok(fs.readdirSync(path.join(records, 'milestones', id)).some((file) => /multiply/i.test(file)));
    const shown = await milestonesOf(root, env(root));
    assert.deepStrictEqual(shown.map(([shownId]) => shownId), ['m1', id]);
    assert.match(JSON.stringify(shown[1]), /Multiply/);
    assert.equal((await tools.knowledge(who, {})).problem?.includes('not in the Relay app yet'), true, 'knowledge says plainly it comes later');
  });

  test('a chat request that fits no milestone goes in Side Requests, made the first time and first on the roadmap; the agent is told to build what the owner asked for', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    const plan = createPlan(env(root), runtime, () => undefined);
    const tools = agentTools(runtime, plan, () => root, undefined, undefined, async () => null);
    const session = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: root });
    runtime.journal.setRunnerInfo(session.id, { runner: { byOwner: true } });
    const who = { sessionId: session.id, agent: 'Lead', chat: 'Fix it' };
    const plan1 = '## Outcome\nThe button says Add note.\n\n## Acceptance\n- [ ] The button reads "Add note" (proof: tests)\n\n## Tasks\n- [ ] Rename it\n';
    const saved = await tools.saveSlice(who, { milestone: 'Side Requests', title: 'Name the button Add note', plan: plan1 });
    assert.strictEqual(saved.problem, null, String(saved.problem));
    assert.match(String(saved.said), /The user asked for it in this chat, so start it now with slice_build/);
    const shown = await milestonesOf(root, env(root));
    assert.deepStrictEqual(shown.map(([id]) => id), ['side-requests', 'm1'], 'first on the roadmap');
    assert.match(JSON.stringify(shown[0]), /Name the button Add note/);
    // A second one goes in the same milestone; none is made twice
    assert.strictEqual((await tools.saveSlice(who, { milestone: 'side-requests', title: 'Fix the footer', plan: plan1.replace('Add note', 'the footer') })).problem, null);
    assert.deepStrictEqual((await milestonesOf(root, env(root))).map(([id]) => id), ['side-requests', 'm1']);
  });

  test('on the first start, work an older version left in a plain chat\'s job copy becomes a plan in Side Requests, "Bring in: …", saved as any slice is; an empty copy is removed; nothing twice', async () => {
    const root = path.join(tmp, 'project');
    const git = (...args: string[]) => execFileSync('git', args, { cwd: root, encoding: 'utf8' });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    roadmapIn(path.join(root, '.relay'));
    write(path.join(root, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-qm', 'start');
    // (a runtime that makes copies of the project, as the app's does)
    await runtime.shutdown();
    runtime = new Runtime({ storePath: path.join(tmp, 'relay2.db'), worktreesHome: path.join(tmp, 'copies') });
    const chat = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: root });
    // (the old version's chat, at rest)
    runtime.journal.setSessionState(chat.id, 'idle');
    const copyFor = async (objective: string) => {
      const run = runtime.orchestration.createRun({ objective, coordinatorSessionId: chat.id });
      const made = await runtime.worktrees?.create({ folder: root, label: 'lead', runId: run.id });
      assert.ok(made?.ok);
      return { run, copy: made.value };
    };
    const full = await copyFor('Tidy the parser\nAnd say why.');
    write(path.join(full.copy.path, 'a.txt'), 'tidied\n');
    const empty = await copyFor('Look around');
    const plan = createPlan(env(root), runtime, () => undefined);
    assert.strictEqual(await plan.bringInJobCopies(), 1);
    const side = loadWorkspaceRoadmap(root).milestones.find((milestone) => milestone.id === 'side-requests');
    assert.deepStrictEqual(side?.slices.map((slice) => [slice.title, slice.checked, slice.status]), [['Bring in: Tidy the parser', false, 'draft']]);
    const spec = fs.readFileSync(path.join(root, side?.slices[0].specPath as string), 'utf8');
    assert.match(spec, new RegExp(`The work of the earlier chat job "Tidy the parser", kept on the branch \`${full.copy.branch}\`, is in the project\\.`));
    assert.match(spec, /- \[ \] The project's tests pass with this change \(proof: tests\)/);
    // Its work is on its branch, which is kept; the empty copy is gone; both jobs are closed
    assert.strictEqual(git('show', `${full.copy.branch}:a.txt`), 'tidied\n');
    assert.deepStrictEqual([runtime.worktrees?.get(full.copy.id)?.state, runtime.worktrees?.get(empty.copy.id)?.state], ['ready', 'removed']);
    assert.deepStrictEqual([full.run.id, empty.run.id].map((id) => runtime.orchestration.getRun(id)?.state), ['completed', 'completed']);
    // The next start finds nothing to do
    assert.strictEqual(await createPlan(env(root), runtime, () => undefined).bringInJobCopies(), 0);
    assert.strictEqual(loadWorkspaceRoadmap(root).milestones.find((milestone) => milestone.id === 'side-requests')?.slices.length, 1);
  });

  test('Request changes on a done slice: a new slice "Changes to …" in its milestone, following it, the owner\'s words its brief, agreed and built at once; never sent empty', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    const plan = createPlan(env(root), runtime, () => undefined);
    const handlers = planRequests(plan, { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    const original = '.relay/milestones/m1/01-a.md';
    const ask = (text: string) => handlers['host.plan.changeDone']({ specPath: original, text }) as Promise<{ problem: string | null; specPath: string | null }>;
    assert.match(String((await ask('show the sum in bold')).problem), /Only a done slice/);
    (runtime as unknown as { core: { run(sql: string, ...params: unknown[]): void } }).core.run("INSERT INTO slices (id, project, spec_path, state, run_id, merge_commit, merged_at, created_at, updated_at) VALUES ('s1', ?, ?, 'done', 'r1', 'abc1234', 1, 1, 1)", root, original);
    assert.match(String((await ask('   ')).problem), /Say what should change first/);
    const sent = await ask('show the sum in bold');
    assert.equal(sent.specPath, '.relay/milestones/m1/02-changes-to-add-numbers.md');
    // (built at once: with no agent to build it in this test, the build itself is what says no)
    assert.match(String(sent.problem), /no agent named Lead/);
    const made = loadWorkspaceRoadmap(root).milestones[0].slices.find((slice) => slice.specPath === sent.specPath);
    assert.equal(made?.title, 'Changes to Add numbers');
    assert.equal(made?.spec?.follows, original);
    assert.equal(made?.spec?.outcome, 'Show the sum in bold.');
    assert.deepStrictEqual(made?.spec?.acceptance.map((item) => [item.id, item.text]), [['asked', 'Show the sum in bold.'], ['suite-green', "The project's tests pass"]]);
    assert.equal(made?.status, 'draft', 'built from its plan as written: nothing is agreed, and it is not merged');
    const shown = (await handlers['host.plan.get']()) as { milestones: { slices: { specPath: string; follows?: string | null }[] }[] };
    assert.equal(shown.milestones[0].slices.find((slice) => slice.specPath === sent.specPath)?.follows, original);
  });

  test('Revert a done slice: a new slice "Revert …" in its milestone, its one check the tests, built at once; never twice, never without its commit, and the data only with its backup', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    const handlers = planRequests(createPlan(env(root), runtime, () => undefined), { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    const original = '.relay/milestones/m1/01-a.md';
    const revert = (restore = false) => handlers['host.plan.revert']({ specPath: original, restore }) as Promise<{ problem: string | null; specPath: string | null }>;
    assert.match(String((await revert()).problem), /Only a done slice/);
    const core = (runtime as unknown as { core: { run(sql: string, ...params: unknown[]): void } }).core;
    core.run("INSERT INTO slices (id, project, spec_path, state, run_id, merge_commit, merged_at, created_at, updated_at) VALUES ('s1', ?, ?, 'done', 'r1', NULL, 1, 1, 1)", root, original);
    assert.match(String((await revert()).problem), /no record of the commit that added it/);
    core.run("UPDATE slices SET merge_commit = 'abc1234' WHERE id = 's1'");
    assert.match(String((await revert(true)).problem), /backup of your data from before this slice is not there/);
    const made = await revert();
    assert.equal(made.specPath, '.relay/milestones/m1/02-revert-add-numbers.md');
    assert.match(String(made.problem), /no agent named Lead/, 'built at once');
    const slice = loadWorkspaceRoadmap(root).milestones[0].slices.find((one) => one.specPath === made.specPath);
    assert.equal(slice?.title, 'Revert Add numbers');
    assert.equal(slice?.spec?.reverts, original);
    assert.equal(slice?.spec?.restoreData, undefined);
    assert.deepStrictEqual(slice?.spec?.acceptance.map((item) => [item.id, item.text]), [['suite-green', "The project's tests pass"]]);
    assert.match(String(slice?.spec?.tasks[0]?.text), /Relay reverts the commit that added it \(`abc1234`\)/);
    assert.match(String((await revert()).problem), /already being reverted/);
  });

  test('a slice is built from its plan as it is written, whoever asks for it: nothing is agreed first, by the owner or by the asking', async () => {
    const root = path.join(tmp, 'project');
    roadmapIn(path.join(root, '.relay'));
    const plan = createPlan(env(root), runtime, () => undefined);
    const tools = agentTools(runtime, plan, () => root, undefined, undefined, async () => null);
    const chatOf = (byOwner: boolean) => {
      const session = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'generic', cwd: root });
      runtime.journal.setRunnerInfo(session.id, { runner: { byOwner } });
      return { sessionId: session.id, agent: 'Lead', chat: byOwner ? 'Fix it' : 'A job' };
    };
    // (a plan nobody agreed: it is ready to build; with no agent to build it in this test, the build itself is what says no)
    assert.equal(loadWorkspaceRoadmap(root).milestones[0].slices[0].status, 'draft');
    assert.equal((plan.get().milestones[0].slices[0] as { line: string }).line, 'Plan · ready to build');
    assert.deepStrictEqual(plan.get().milestones[0].ready, ['.relay/milestones/m1/01-a.md']);
    for (const byOwner of [false, true]) {
      const said = await tools.build(chatOf(byOwner), { slice: '.relay/milestones/m1/01-a.md' });
      assert.match(String(said.problem), /no agent named Lead/);
      assert.doesNotMatch(String(said.problem), /agree/);
    }
    // And from the screens: one request, with nothing to agree and nothing to ask back
    const handlers = planRequests(plan, { runtime, root: () => root, changed: () => undefined, writeSetting: async () => undefined, topicTitles: () => new Map() });
    assert.deepStrictEqual(Object.keys((await handlers['host.plan.build']({ specPath: '.relay/milestones/m1/01-a.md' })) as object), ['problem']);
    assert.equal('host.plan.agree' in handlers, false);
  });
});
