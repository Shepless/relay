// test-seconds: 6
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { callTool, describeTools, TOOLS, TOUCHES } from '../runtime/orchestration/tools';
import { composeOf, namedFiles } from '../runtime/product/ProductRuns';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import type { Item, Session } from '../shared/contracts/journal';
import type { AgentEdit, AgentSave } from '../shared/contracts/team';
import { CHANGED_NOTICE, changeSaid } from '../shared/relayChanged';
import { DEFAULTS, readSettings } from '../shared/settings';
import { buildTeam, readAgentForEdit, removeAgent, saveAgent } from '../team/TeamModel';
import { modelTiersSuite } from '../team/ModelTiers.test';
import { linksOf } from '../shared/touched';
import { agentTools, type LeadSettings } from './agentTools';
import { leadActions } from './leadActions';
import { limitSaid } from './leadUsage';
import { createPlan, planScopeLines, sliceScopeWarnings, type PlanEnv } from './PlanService';
import { LEAD_TOOLS_NOTE, slicePlanOf } from './runtimeDeps';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The project's commands, scripted by what is run: each command is answered by the first rule that matches it. */
class Commands implements CommandRunner {
  seen: string[] = [];
  seenCwd: string[] = [];
  rules: { when: RegExp; code: number; tail?: string }[] = [];
  /** What a command does besides answering (a product's start that listens at its address, its stop). */
  after: (command: string, code: number) => void = () => undefined;
  async run(input: Parameters<CommandRunner['run']>[0]) {
    this.seen.push(input.command);
    this.seenCwd.push(input.cwd);
    const rule = this.rules.find((one) => one.when.test(input.command));
    this.after(input.command, rule?.code ?? 0);
    return { code: rule?.code ?? 0, timedOut: false, tail: rule?.tail ?? '' };
  }
}

const LEAD_TOOLS = ['run_recipe_save', 'build_recipe_save', 'slice_stop', 'slice_revert', 'project_setting_set', 'backup_restore', 'release_go', 'slice_move', 'agent_read', 'agent_save', 'agent_remove', 'agent_reset', 'topic_save', 'topic_write', 'topic_merge', 'topic_split', 'topic_remove', 'house_rules', 'release_recipe_save', 'chat_manage', 'needs_dismiss', 'ai_tools', 'project_setup', 'git_tidy', 'failure_settle', 'project_remove', 'command_run'];
const PLAN = (what: string) => `## Outcome\n\n${what} works.\n\n## Acceptance\n\n- [ ] ${what} gives the right answer (proof: tests | id: right-answer)\n\n## Tasks\n\n- [ ] Write it\n`;
const steps = (...list: Record<string, unknown>[]) => list;

suite('The agent in charge\'s own tools: who is given them, and how each one is worded and linked', () => {
  test('only the agent in charge, in a chat of its own, is offered its own tools; the tools note it alone is told names exactly those', () => {
    assert.deepEqual(TOOLS.filter((one) => one.audience === 'lead').map((one) => one.name), LEAD_TOOLS);
    const offered = (session: Partial<Session>, leads: boolean) =>
      describeTools({ session: () => ({ id: 's', agentName: 'Lead', dispatchId: null, runner: {}, ...session }) as Session, mayCoordinate: () => true, leads: () => leads } as never, 's').map((one) => one.name);
    assert.deepEqual(LEAD_TOOLS.filter((name) => offered({}, true).includes(name)), LEAD_TOOLS);
    assert.deepEqual(LEAD_TOOLS.filter((name) => offered({}, false).includes(name)), [], 'another agent in a chat');
    assert.deepEqual(LEAD_TOOLS.filter((name) => offered({ dispatchId: 'd1' }, true).includes(name)), [], 'a helper or a builder, whatever its agent');
    const named = [...LEAD_TOOLS_NOTE.matchAll(/\b([a-z]+(?:_[a-z]+)+)\b/g)].map((found) => found[1]).filter((name) => TOOLS.some((one) => one.name === name));
    assert.deepEqual([...new Set(named)].sort(), [...LEAD_TOOLS].sort());
  });

  test('the agent in charge is told to reply short: one or two sentences when it acts, never the plan restated, no identifiers, no lists unless asked, no closing summary', () => {
    for (const said of [/one or two sentences, what you did and why it matters now/, /Never restate a slice's plan, checks, files or code/, /No headings, no bullet lists, no bold run-ins/, /never more than five bullets/, /Never name file paths, SQL, function names/, /No closing summary/]) {
      assert.match(LEAD_TOOLS_NOTE, said);
    }
    assert.doesNotMatch(LEAD_TOOLS_NOTE, /Requested/);
  });

  test('what each one touches is linked under the reply: the Run page, the slice, Settings, the release, the data', () => {
    assert.deepEqual(linksOf(TOUCHES.run_recipe_save({})), [{ to: 'run' }]);
    assert.deepEqual(linksOf(TOUCHES.build_recipe_save({})), [{ to: 'run' }]);
    assert.deepEqual(linksOf(TOUCHES.slice_stop({ slice: '.relay/milestones/m1/01-a.md' })), [{ to: 'slice', specPath: '.relay/milestones/m1/01-a.md' }, { to: 'board' }]);
    assert.deepEqual(linksOf(TOUCHES.slice_revert({ slice: './.relay/milestones/m1/01-a.md' })), [{ to: 'slice', specPath: '.relay/milestones/m1/01-a.md' }, { to: 'board' }]);
    assert.deepEqual(linksOf(TOUCHES.project_setting_set({ setting: 'model' })), [{ to: 'settings' }]);
    assert.deepEqual(linksOf(TOUCHES.release_go({ milestone: 'm1' })), [{ to: 'release', milestone: 'm1' }]);
    assert.deepEqual(linksOf(TOUCHES.backup_restore({ backup: 'x' })), [{ to: 'data' }]);
  });

  test('a compose command is checked with its own files and project name; any other with the files it names', () => {
    assert.deepEqual(composeOf('docker compose -f docker-compose.yml -f docker-compose.native.yml -p tiktok-dev up --build -d && docker compose run --rm backend true'), { args: ['-f', 'docker-compose.yml', '-f', 'docker-compose.native.yml', '-p', 'tiktok-dev'], files: ['docker-compose.yml', 'docker-compose.native.yml'] });
    assert.deepEqual(composeOf('docker-compose --file=dev.yml --env-file ".env local" up -d'), { args: ['--file', 'dev.yml', '--env-file', `'.env local'`], files: ['dev.yml', '.env local'] });
    assert.deepEqual(composeOf('docker compose up -d'), { args: [], files: [] });
    assert.equal(composeOf('npm run dev'), undefined);
    assert.deepEqual(namedFiles('bash scripts/dev.sh --port=5175 && ./bin/serve http://localhost:5175'), ['scripts/dev.sh', './bin/serve']);
    assert.deepEqual(namedFiles('PORT=3000 npm run dev -- --host 0.0.0.0'), []);
  });

  test('every line is said from one place, in plain words', () => {
    assert.equal(changeSaid({ kind: 'run_recipe', fields: ['its start command', 'its stop command'] }), 'Lead changed how the product runs: its start command and its stop command.');
    assert.equal(changeSaid({ kind: 'setting', label: 'model', value: 'opus', agent: 'Coder' }), 'Lead set Coder\'s model to opus.');
    assert.equal(changeSaid({ kind: 'restored', project: 'tiktok', at: '09:34', problem: null }), 'tiktok\'s data is restored to the backup of 09:34. Your data as it was just before is backed up too.');
  });
});

/**
 * The seven on an engine with scripted agents, scripted commands and a real repository, through the plan service the
 * screens use: each acts through the path its button takes, refuses with a plain reason, and says one line in the chat.
 */
suite('The agent in charge\'s own tools, at work', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  let commands: Commands;
  let lead: Session;
  let plan: ReturnType<typeof createPlan>;
  const stops: (() => void)[] = [];
  const written: { key: string; value: unknown }[] = [];
  const saved: AgentSave[] = [];
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string) => (fs.mkdirSync(path.dirname(file), { recursive: true }), fs.writeFileSync(file, text));
  const call = async (name: string, args: Record<string, unknown> = {}) => callTool(runtime.tools, lead.id, name, args);
  const lines = () => runtime.journal.listItems(lead.id).filter((item: Item) => item.kind === 'notice' && item.payload.noticeKind === CHANGED_NOTICE).map((item) => String(item.payload.text));
  const record = (specPath: string) => runtime.sliceRecords.get(repo, specPath);
  const runJson = () => JSON.parse(fs.readFileSync(path.join(records, 'run.json'), 'utf8')) as Record<string, unknown>;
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
  const team: LeadSettings['team'] = {
    read: (name) => (['Lead', 'Coder', 'Reviewer'].includes(name) ? { problem: null, edit: { name, scope: 'shared', exists: true, own: (name === 'Coder' ? { effort: 'low' } : {}) as Record<string, string>, instructions: '', source: 'builtin', canReset: false } satisfies AgentEdit } : { problem: null, edit: { name, scope: 'shared', exists: false, own: {}, instructions: '', source: null, canReset: false } satisfies AgentEdit }),
    save: (save) => (saved.push(save), { problem: null }),
  };
  const open = async (): Promise<Session> => {
    const opened = await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo });
    assert.ok(opened.ok);
    return opened.value;
  };
  /** The engine started, the new core on, the plan moved into the store, and Relay's actions given as the app gives them. */
  const start = async () => {
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    plan = createPlan(env(repo), runtime, () => undefined);
    assert.equal(plan.movePlan()?.state, 'moved');
    runtime.relayActions = agentTools(runtime, plan, () => repo, undefined, undefined, async () => null, { write: async (key, value) => void written.push({ key, value }), team, runners: () => ['Claude Code', 'Antigravity'] });
    lead = await open();
  };

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    world.inCharge = 'Lead';
    commands = new Commands();
    world.commands = commands;
    world.slicePlan = slicePlanOf as typeof world.slicePlan;
    written.length = 0;
    saved.length = 0;
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    fs.writeFileSync(path.join(repo, 'docker-compose.yml'), 'services:\n  app:\n    image: scratch\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    write(path.join(records, 'roadmap.md'), '# Roadmap\n\n## m1: First things\n\n- status: active\n');
    write(path.join(records, 'milestones', 'm1', 'roadmap.md'), '---\ntitle: First things\nmilestone: m1\n---\n\n- [ ] `01-parser.md` The parser\n');
    write(path.join(records, 'milestones', 'm1', '01-parser.md'), `---\ntitle: The parser\n---\n\n${PLAN('The parser')}`);
    world.agents.Reviewer = { onDispatch: steps({ relay: { tool: 'verdict', args: { verdict: 'approve' } } }) };
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useStoredPlans(undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('slice_save: still saves, but warns when its plan names files outside its lanes or its scope is too big; silent when they match', async () => {
    await start();
    const scoped = (files: string) => `## Outcome\n\nRoutes pick well.\n\n## Acceptance\n\n- [ ] ${files} pick the route (proof: tests | id: route)\n\n## Tasks\n\n- [ ] Change it\n`;
    const missing = await call('slice_save', { milestone: 'm1', title: 'Route picking', kind: 'bug', plan: scoped('`src/team/RoutePick.ts` and src/plan/Other.ts'), lanes: ['src/team/**'] });
    assert.equal(missing.isError, false, missing.text);
    assert.match(missing.text, /^Added the slice .*\n\nWarning \(it is saved; [^\n]*\n- Its plan names src\/plan\/Other\.ts, which is not in its lanes/);
    assert.doesNotMatch(missing.text, /RoutePick/);
    assert.ok(plan.get().milestones.flatMap((one) => one.slices).some((one) => one.title === 'Route picking'), 'saved all the same');
    const clean = await call('slice_save', { milestone: 'm1', title: 'Route picking too', kind: 'bug', plan: scoped('src/team/RoutePick.ts and src/plan/Other.ts'), lanes: ['src/team/**', 'src/plan/Other.ts'] });
    assert.equal(clean.isError, false, clean.text);
    assert.doesNotMatch(clean.text, /Warning/);
    // (only its lanes changed: read back from the saved plan)
    const spec = path.posix.basename(plan.get().milestones.flatMap((one) => one.slices).find((one) => one.title === 'Route picking too')?.specPath as string);
    const relaned = await call('slice_save', { milestone: 'm1', slice: spec, lanes: ['src/team/**'] });
    assert.match(relaned.text, /Its plan names src\/plan\/Other\.ts, which is not in its lanes/);
    const big = await call('slice_save', { milestone: 'm1', title: 'Everything', kind: 'bug', plan: scoped('Routes'), lanes: ['src/a.ts', 'src/b.ts', 'src/c.ts', 'src/d.ts', 'src/e.ts', 'src/f.ts', 'src/g.ts'] });
    assert.match(big.text, /Its lanes list 7 files \(more than 6\): split it/);
  });

  test('run_recipe_save: checked before it is saved (an invalid compose file is refused, a missing one named), the previous one kept, one line; with prove, a start that fails puts the previous one back and starts it', async () => {
    await start();
    // Nothing to start from: both commands are needed
    assert.deepEqual(await call('run_recipe_save', { start: 'docker compose up -d' }), { text: 'Refused: Relay does not know how to run this project yet, so give both its start and its stop command', isError: true });
    // A compose file it names that is not there: refused before Docker is asked
    const missing = await call('run_recipe_save', { start: 'docker compose -f docker-compose.native.yml up -d', stop: 'docker compose down' });
    assert.equal(missing.isError, true);
    assert.match(missing.text, /names docker-compose\.native\.yml, which is not in the project/);
    // Compose does not accept it: refused with Compose's own words, and nothing saved
    commands.rules = [{ when: /config -q/, code: 15, tail: 'service "worker" refers to undefined volume data: invalid compose project' }];
    const invalid = await call('run_recipe_save', { start: 'docker compose -f docker-compose.yml -p scratch-dev up -d', stop: 'docker compose -f docker-compose.yml -p scratch-dev down' });
    assert.deepEqual(invalid, { text: 'Refused: nothing was saved: Docker Compose cannot read it: service "worker" refers to undefined volume data: invalid compose project.', isError: true });
    assert.equal(commands.seen.filter((command) => /config -q/.test(command)).at(-1), 'docker compose -f docker-compose.yml -p scratch-dev config -q', 'with its own -f and -p, in the project folder');
    assert.equal(fs.existsSync(path.join(records, 'run.json')), false);
    assert.deepEqual(lines(), [], 'a refusal says nothing in the chat');
    // Accepted: saved in Relay's records, one line
    commands.rules = [];
    const first = await call('run_recipe_save', { start: 'docker compose -f docker-compose.yml -p scratch-dev up -d', stop: 'docker compose -f docker-compose.yml -p scratch-dev down', url: 'http://localhost:5175' });
    assert.equal(first.isError, false, first.text);
    assert.deepEqual(runJson(), { start: 'docker compose -f docker-compose.yml -p scratch-dev up -d', stop: 'docker compose -f docker-compose.yml -p scratch-dev down', url: 'http://localhost:5175' });
    assert.deepEqual(lines(), ['Lead changed how the product runs: its start command, its stop command and its address.']);
    // Only what changes is given; the one it replaces is kept beside it
    assert.equal((await call('run_recipe_save', { start: 'docker compose up -d', stop: 'docker compose down' })).isError, false);
    assert.equal(runJson().url, 'http://localhost:5175');
    assert.equal(JSON.parse(fs.readFileSync(path.join(records, 'run.previous.json'), 'utf8')).start, 'docker compose -f docker-compose.yml -p scratch-dev up -d');
    assert.equal(lines().length, 2);
    // What is done to the running product after a merge (refresh): taken, checked the same way, said in the one line
    const noScript = await call('run_recipe_save', { refresh: [{ when: 'backend/scripts/*.py', run: 'scripts/dev/reload-daemons.sh --rebuild' }] });
    assert.deepEqual(noScript, { text: 'Refused: nothing was saved: The rule of "After a merge": it names scripts/dev/reload-daemons.sh, which is not in the project.', isError: true });
    assert.equal((await call('run_recipe_save', { refresh: [{ when: ['backend/**', 'physics/**'], restart: 'all', what: 'restarted the product' }] })).isError, false);
    assert.deepEqual(runJson().refresh, [{ when: ['backend/**', 'physics/**'], restart: 'all', what: 'restarted the product' }]);
    assert.equal(lines().at(-1), 'Lead changed how the product runs: what is done to it after a merge.');
    // Proved: the product is running with the old commands; the new start fails, so the old way is put back and started
    // (a start that goes through listens at the product's address, as a real one would; its stop lets go of it)
    commands.after = (command, code) => {
      if (/^bash start-/.test(command) && code === 0) {
        world.ports[5175] = { pid: '4242', command: 'node' };
      } else if (/^echo stop-/.test(command)) {
        delete world.ports[5175];
      }
    };
    fs.writeFileSync(path.join(repo, 'start-old.sh'), '');
    fs.writeFileSync(path.join(repo, 'start-new.sh'), '');
    assert.equal((await call('run_recipe_save', { start: 'bash start-old.sh', stop: 'echo stop-old' })).isError, false);
    assert.equal(await plan.runStart('main'), null);
    assert.equal((await plan.runGet()).run?.state, 'running');
    commands.seen = [];
    commands.rules = [{ when: /start-new/, code: 1, tail: 'Error: port 5175 is already in use' }];
    // (commands the owner has not allowed yet: a card first, never the Run page's dialog, and nothing done until the click)
    const asked = await call('run_recipe_save', { start: 'bash start-new.sh', stop: 'echo stop-new', prove: true });
    assert.deepEqual(asked, { text: 'Waiting for the owner\'s click on the card in this chat: only "Allow them" does it, and nothing is done yet. End your turn: what came of it arrives as a message.', isError: false });
    const card = runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.state === 'open').at(-1) as Item;
    assert.equal(card.payload.title, 'Run ws with these commands? To start it: bash start-new.sh. To stop it: echo stop-new. Relay runs them for you from now on.');
    assert.deepEqual([commands.seen, runJson().start], [[], 'bash start-old.sh']);
    assert.ok(runtime.sessions.answer(lead.id, card.itemId, { optionId: 'yes' }).ok);
    await waitFor('Lead to be told', () => runtime.journal.listItems(lead.id).some((item) => item.kind === 'user_message' && String(item.payload.text) === 'The user said "Allow them": Relay may run ws with those commands. Save the run recipe again with prove now: its commands may run.'));
    const proved = await call('run_recipe_save', { start: 'bash start-new.sh', stop: 'echo stop-new', prove: true });
    assert.deepEqual(proved, { text: 'Refused: it did not start with the new commands: Run bash start-new.sh failed: Error: port 5175 is already in use. Relay put the previous way back, and it is running that way again.', isError: true });
    assert.deepEqual(commands.seen, ['echo stop-old', 'bash start-new.sh', 'echo stop-new', 'bash start-old.sh'], 'stopped with the commands that started it; the new one tried; what it left stopped; the old one started');
    assert.deepEqual([runJson().start, runJson().stop], ['bash start-old.sh', 'echo stop-old']);
    assert.equal((await plan.runGet()).run?.state, 'running');
    assert.equal(lines().at(-1), 'Lead changed how the product runs (its start command and its stop command), but it did not start with that, so Relay put the previous way back.');
    // And one that starts is kept, said once
    commands.rules = [];
    const started = await call('run_recipe_save', { start: 'bash start-new.sh', stop: 'echo stop-new', prove: true });
    assert.equal(started.isError, false, started.text);
    assert.deepEqual([runJson().start, (await plan.runGet()).run?.state, lines().at(-1)], ['bash start-new.sh', 'running', 'Lead changed how the product runs: its start command and its stop command. It started with the new commands.']);
    // An address that is not a web address
    assert.deepEqual(await call('run_recipe_save', { url: 'localhost:5175' }), { text: 'Refused: nothing was saved: The address must be a web address, like http://localhost:3000.', isError: true });
    // A script it names that is not there
    const script = await call('run_recipe_save', { start: './scripts/serve.sh' });
    assert.deepEqual(script, { text: 'Refused: nothing was saved: It names ./scripts/serve.sh, which is not in the project.', isError: true });
  });

  test('build_recipe_save: saving runs the baseline with it at once and keeps it only if it passes; a failing one is put back with what failed; the owner\'s check-command still wins', async () => {
    await start();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
    assert.equal(runtime.newCore.baselineOf(repo)?.recipe?.test, 'npm test');
    const runs = () => world.logged.filter((line) => line.event === 'baseline.started').length;
    const before = runs();
    // Passes: kept as the agent in charge set it, and said
    const passed = await call('build_recipe_save', { test: 'node check.js', copy: ['.env'] });
    assert.equal(passed.isError, false, passed.text);
    assert.equal(runs(), before + 1, 'the baseline ran at once, and was waited for');
    assert.ok(commands.seen.includes('node check.js'));
    assert.deepEqual([runtime.newCore.baselineOf(repo)?.state, runtime.newCore.baselineOf(repo)?.recipe?.test, runtime.newCore.baselineOf(repo)?.recipe?.copy, runtime.newCore.baselineOf(repo)?.recipe?.source], ['passed', 'node check.js', ['.env'], 'set']);
    assert.match(lines().at(-1) ?? '', /^Lead changed how the project is built and tested \(its test command and the files a copy is given\); it installs and its tests pass with that in \d+ s\.$/);
    // Fails: the previous recipe is put back, and what failed is in the answer
    commands.rules = [{ when: /^node broken\.js$/, code: 1, tail: 'Error: Cannot find module ./broken' }];
    const failed = await call('build_recipe_save', { test: 'node broken.js' });
    assert.equal(failed.isError, true);
    assert.match(failed.text, /^Refused: it did not pass the check that the project can be built, so the previous recipe stays: Its tests do not pass in a fresh copy: `node broken\.js` ended with exit code 1/);
    assert.match(failed.text, /Cannot find module \.\/broken/);
    assert.deepEqual([runtime.newCore.baselineOf(repo)?.state, runtime.newCore.baselineOf(repo)?.recipe?.test], ['passed', 'node check.js']);
    assert.equal(runtime.newCore.holds(repo), undefined, 'builds are not held by a try that was put back');
    assert.equal(lines().at(-1), 'Lead tried a new way to build and test the project (its test command); it did not pass, so Relay kept the previous one.');
    // A later baseline tries the saved recipe first, as it was set
    commands.rules = [];
    assert.equal((await runtime.newCore.runBaseline(repo)).recipe?.test, 'node check.js');
    // The owner's check-command in the rules still names the test command
    write(path.join(records, 'rules.md'), 'check-command: npm run verify\n');
    const ruled = await call('build_recipe_save', { test: 'node other.js' });
    assert.equal(ruled.isError, false, ruled.text);
    assert.match(ruled.text, /The project's rules name `npm run verify` as its tests, and that is what Relay runs\./);
    assert.equal(runtime.newCore.baselineOf(repo)?.recipe?.test, 'npm run verify');
    assert.equal(runtime.testCommandOf(repo), 'npm run verify');
    // Nothing to change
    assert.deepEqual(await call('build_recipe_save', {}), { text: 'Refused: say what changes: install, test, link, copy, ports or data', isError: true });
  });

  test('slice_stop, slice_revert, project_setting_set and release_go: through the Board\'s Stop, the Revert button, Settings and the release card, each refusing what it cannot do', async () => {
    world.milestones = [{ key: 'm1', title: 'First things', slices: ['.relay/milestones/m1/01-parser.md'] }];
    world.agents.Coder = { onDispatch: steps({ wait: 60000, only: 'Slow thing' }, { write: { path: 'a.txt', text: 'built\n' }, unless: 'what it does now|Slow thing|Revert' }) };
    await start();
    const A = '.relay/milestones/m1/01-parser.md';
    // Reverting what is not merged is refused, as the button would
    assert.deepEqual(await call('slice_revert', { slice: A }), { text: 'Refused: Only a done slice can be reverted.', isError: true });
    assert.equal((await plan.build(A)).problem, null);
    await waitFor('the parser to be merged', () => record(A)?.state === 'done', 60000);

    // release_go: none prepared yet
    assert.deepEqual(await call('release_go', { milestone: 'm1' }), { text: 'Refused: no release of First things is prepared: one is prepared when its last slice is merged', isError: true });
    await runtime.releases.saveRecipe(repo, { kind: 'command', command: 'node release.js' }, 'test');
    await waitFor('the release to be prepared', () => plan.get().milestones.find((one) => one.id === 'm1')?.release?.state === 'ready');
    commands.seen = [];
    // The card is put; nothing is released until the owner clicks. "Not yet" releases nothing
    const asked = await call('release_go', { milestone: 'm1' });
    assert.equal(asked.isError, false, asked.text);
    const card = () => runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.state === 'open').at(-1) as Item;
    assert.deepEqual([card().payload.title, (card().payload.options as { label: string }[]).map((option) => option.label)], ['Release First things of ws?', ['Release it', 'Not yet']]);
    assert.equal(lines().at(-1), 'Lead asked you whether to release First things of ws.');
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.deepEqual([commands.seen.includes('node release.js'), plan.get().milestones.find((one) => one.id === 'm1')?.release?.state], [false, 'ready']);
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: 'not_yet' }).ok);
    await waitFor('"not yet" to be said', () => lines().at(-1) === 'First things of ws is not released yet, as you said.');
    assert.deepEqual([commands.seen.includes('node release.js'), plan.get().milestones.find((one) => one.id === 'm1')?.release?.state], [false, 'ready']);
    // "Release it" releases it, through the release card's own path, and Lead is told
    assert.equal((await call('release_go', { milestone: 'm1' })).isError, false);
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: 'release' }).ok);
    await waitFor('the release', () => plan.get().milestones.find((one) => one.id === 'm1')?.release?.state === 'released');
    assert.ok(commands.seen.includes('node release.js'));
    await waitFor('the line', () => lines().at(-1) === 'First things of ws is released.');
    await waitFor('Lead to be told', () => runtime.journal.listItems(lead.id).some((item) => item.kind === 'user_message' && /^The user said "Release it": First things of ws is released\./.test(String(item.payload.text))));
    assert.deepEqual(await call('release_go', { milestone: 'm1' }), { text: 'Refused: First things is released already', isError: true });

    // slice_revert: a new slice "Revert …", built and merged like any; one line
    const reverted = await call('slice_revert', { slice: A });
    assert.equal(reverted.isError, false, reverted.text);
    assert.equal(lines().at(-1), 'Lead started "Revert The parser": it takes what that slice added back out, through the usual build, tests and check.');
    const revert = plan.get().milestones.flatMap((one) => one.slices).find((one) => one.title === 'Revert The parser')?.specPath as string;
    await waitFor('the revert to be merged', () => record(revert)?.state === 'done', 60000);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');

    // slice_stop: one in the queue is taken out of it; one being built is stopped, its work kept
    const slow = await plan.saveSlice({ milestone: 'm1', title: 'Slow thing', plan: PLAN('Slow thing') }, 'Lead');
    const after = await plan.saveSlice({ milestone: 'm1', title: 'After it', plan: PLAN('After it'), depends: [path.posix.basename(slow.specPath as string)] }, 'Lead');
    const S = slow.specPath as string;
    const B = after.specPath as string;
    assert.deepEqual(await plan.buildWhenReady(B), { problem: null, queued: true });
    assert.equal((await call('slice_stop', { slice: B })).isError, false);
    assert.equal(plan.get().milestones.flatMap((one) => one.slices).find((one) => one.specPath === B)?.queued ?? false, false);
    assert.equal(lines().at(-1), 'Lead took "After it" out of the queue.');
    assert.equal((await plan.build(S)).problem, null);
    await waitFor('the slow slice to be building', () => record(S)?.state === 'building');
    const stopped = await call('slice_stop', { slice: S });
    assert.equal(stopped.isError, false, stopped.text);
    await waitFor('it to stop', () => record(S)?.state !== 'building');
    assert.equal(lines().at(-1), 'Lead stopped "Slow thing". Its work so far is kept.');
    assert.deepEqual(await call('slice_stop', { slice: S }), { text: 'Refused: It is not being built, so there is nothing to stop.', isError: true });

    // project_setting_set: a fixed list of settings, each checked; nothing else can be reached
    assert.match((await call('project_setting_set', { setting: 'colour', value: 'dark' })).text, /^Refused: the arguments are not valid \(setting: invalid_value/);
    // (the retired "effort follows the check's size" setting is no longer one of them)
    assert.match((await call('project_setting_set', { setting: 'review.effortFollowsSize', value: 'off' })).text, /^Refused: the arguments are not valid \(setting: invalid_value/);
    assert.deepEqual(await call('project_setting_set', { setting: 'release_by_itself', value: 'maybe' }), { text: 'Refused: release_by_itself is "on" or "off", not "maybe"', isError: true });
    assert.deepEqual(await call('project_setting_set', { setting: 'access', agent: 'Coder', value: 'root' }), { text: 'Refused: access is one of read-only, auto or asks, not "root"', isError: true });
    assert.deepEqual(await call('project_setting_set', { setting: 'access', agent: 'Nobody', value: 'auto' }), { text: 'Refused: There is no agent called Nobody.', isError: true });
    // (an agent has no model or fallbacks of its own: it runs on its model tier)
    for (const setting of ['model', 'fallbacks']) {
      assert.deepEqual(await call('project_setting_set', { setting, agent: 'Coder', value: 'Claude Code/opus' }), { text: `Refused: an agent has no ${setting} of its own: it runs on its model tier. Change the tier's pool (modelTiers.fast, modelTiers.standard or modelTiers.deep), or the agent's tier with agent_save`, isError: true });
    }
    assert.deepEqual([written, saved], [[], []], 'nothing refused was written');
    assert.equal((await call('project_setting_set', { setting: 'release_by_itself', value: 'on' })).isError, false);
    assert.equal((await call('project_setting_set', { setting: 'access', agent: 'Coder', value: 'Read only' })).isError, false);
    assert.deepEqual(written, [{ key: 'release.byItself', value: true }]);
    assert.deepEqual(saved.map((one) => [one.name, one.scope, one.values]), [
      ['Coder', 'shared', { effort: 'low', access: 'read-only' }],
    ]);
    assert.equal(await plan.putBack(S), null);
    assert.deepEqual(lines().slice(-2), ['Lead set releasing by itself to on.', 'Lead set Coder\'s access to read-only.']);
    // (the new core has no setting: it is the one pipeline)
    assert.match((await call('project_setting_set', { setting: 'new_core', value: 'off' })).text, /^Refused: the arguments are not valid \(setting: invalid_value/);
    // The global model tiers: each pool an ordered list of set-up AI tools and models, each effort one of its words
    written.length = 0;
    assert.match((await call('project_setting_set', { setting: 'modelTiers.fast', value: 'Codex/gpt-6-mini' })).text, /^Refused: "Codex\/gpt-6-mini" is not an AI tool and a model this computer has set up/);
    assert.deepEqual(await call('project_setting_set', { setting: 'modelTiers.fast', value: 'haiku' }), { text: 'Refused: each of modelTiers.fast is an AI tool and a model, as "Claude Code/haiku", not "haiku"', isError: true });
    assert.deepEqual(await call('project_setting_set', { setting: 'modelTiers.deepEffort', value: 'max' }), { text: 'Refused: modelTiers.deepEffort is one of low, medium, high, not "max"', isError: true });
    assert.equal((await call('project_setting_set', { setting: 'modelTiers.fast', value: 'Claude Code/haiku,  Antigravity/gemini-4-hydrogen, Claude Code/haiku' })).isError, false);
    assert.equal((await call('project_setting_set', { setting: 'modelTiers.deepEffort', value: 'medium' })).isError, false);
    assert.equal((await call('project_setting_set', { setting: 'modelTiers.standard', value: 'none' })).isError, false);
    assert.deepEqual(written, [{ key: 'modelTiers.fast', value: 'Claude Code/haiku, Antigravity/gemini-4-hydrogen' }, { key: 'modelTiers.deepEffort', value: 'medium' }, { key: 'modelTiers.standard', value: '' }]);
    assert.deepEqual(lines().slice(-3), ['Lead set the Fast model tier (in order) to Claude Code/haiku, Antigravity/gemini-4-hydrogen.', 'Lead set the Deep tier\'s effort to medium.', 'Lead set the Standard model tier (in order) to an empty pool.']);
  });

  test('agent_save and agent_read: an agent\'s model tier and effort are set and shown, a word that is not one refused, and "none" clears it', async () => {
    await start();
    const places = { relay: path.join(world.dir, 'relay-team'), runners: ['Claude Code', 'Antigravity'], builtins: [] };
    const real: LeadSettings['team'] = {
      get: () => buildTeam(places),
      read: (name, scope) => {
        const edit = readAgentForEdit(places, name, scope);
        return typeof edit === 'string' ? { problem: edit } : { problem: null, edit };
      },
      save: (save) => {
        const done = saveAgent(places, save);
        return { problem: typeof done === 'string' ? done : null };
      },
      remove: (name, scope) => {
        const done = removeAgent(places, name, scope);
        return { problem: typeof done === 'string' ? done : null };
      },
    };
    runtime.relayActions = agentTools(runtime, plan, () => repo, undefined, undefined, async () => null, { write: async () => undefined, team: real, runners: () => ['Claude Code', 'Antigravity'] });
    // (a new agent needs no AI tool, model or fallbacks: its tier alone says where it runs)
    const made = await call('agent_save', { name: 'Scout', new: true, tier: 'Deep', effort: 'high', instructions: 'Look around.' });
    assert.equal(made.isError, false, made.text);
    assert.match((await call('agent_read', { name: 'Scout' })).text, /^- Scout: every project\. Tier deep, effort high; access Relay's own\./);
    assert.match((await call('agent_read', {})).text, /\n- Scout: every project\. Tier deep, effort high; access Relay's own\./);
    assert.doesNotMatch((await call('agent_read', {})).text, /Runs on|fallbacks/);
    assert.deepEqual(await call('agent_save', { name: 'Scout', tier: 'turbo' }), { text: 'Refused: the model tier is fast, standard or deep, or none to clear it, not "turbo"', isError: true });
    assert.equal((await call('agent_save', { name: 'Scout', tier: 'none' })).isError, false);
    const read = (await call('agent_read', { name: 'Scout' })).text;
    assert.match(read, /^- Scout: every project\. Tier standard, effort high; access Relay's own\./);
    // (the old fields are not taken: an agent cannot be given an AI tool, model or fallbacks)
    assert.equal((await call('agent_save', { name: 'Scout', runs_on: 'Claude Code', model: 'opus', fallbacks: ['Claude Code/opus'] })).text, 'Refused: say what changes: instructions, tier, effort, access, handoffs, knowledge, description, icon, max_rounds, default or native_subagents');
  });

  test('backup_restore: a card to the owner; nothing is restored until they click "Restore it", which restores through the Run page\'s own path with a fresh backup first', async () => {
    await start();
    fs.writeFileSync(path.join(repo, 'data.db'), 'v1');
    assert.equal((await call('run_recipe_save', { start: 'echo up', stop: 'echo down', content: ['data.db'] })).isError, false);
    assert.equal(await runtime.product.backup(repo, 'before a test'), null);
    const [kept] = runtime.product.backups(repo);
    fs.writeFileSync(path.join(repo, 'data.db'), 'v2');
    assert.match((await call('backup_restore', { backup: 'nope' })).text, /^Refused: there is no backup "nope"\. The backups: /);
    const asked = await call('backup_restore', { backup: kept.id });
    assert.equal(asked.isError, false, asked.text);
    const card = () => runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.state === 'open').at(-1) as Item;
    assert.match(String(card().payload.title), /^Restore ws's data to the backup of \d\d:\d\d\? Everything since then is replaced\.$/);
    assert.deepEqual((card().payload.options as { label: string }[]).map((option) => option.label), ['Restore it', 'Keep the data as it is']);
    assert.match(lines().at(-1) ?? '', /^Lead asked you whether to restore ws's data to the backup of \d\d:\d\d\.$/);
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(fs.readFileSync(path.join(repo, 'data.db'), 'utf8'), 'v2', 'nothing until the owner clicks');
    // "Keep the data as it is": nothing restored
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: 'keep' }).ok);
    await waitFor('"kept" to be said', () => lines().at(-1) === 'ws\'s data is kept as it is.');
    assert.equal(fs.readFileSync(path.join(repo, 'data.db'), 'utf8'), 'v2');
    // "Restore it": restored, with the data as it was backed up first, and Lead told
    assert.equal((await call('backup_restore', { backup: kept.id })).isError, false);
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: 'restore' }).ok);
    await waitFor('the restore', () => fs.readFileSync(path.join(repo, 'data.db'), 'utf8') === 'v1');
    assert.equal(runtime.product.backups(repo).length, 2, 'the data as it was is backed up first');
    assert.equal(runtime.product.backups(repo)[0].why, 'Your data as it was before a restore');
    await waitFor('the line', () => /^ws's data is restored to the backup of \d\d:\d\d\. Your data as it was just before is backed up too\.$/.test(lines().at(-1) ?? ''));
    await waitFor('Lead to be told', () => runtime.journal.listItems(lead.id).some((item) => item.kind === 'user_message' && /^The user said "Restore it": the data is restored/.test(String(item.payload.text))));
  });

  test('an agent\'s thinking on Antigravity (ACP agent_thought_chunk) is recorded as thinking, and only its message as the reply', async () => {
    await start();
    // (word for word what Lead on Antigravity · gemini-4-neon thought and said, tiktok, 2026-11-30 11:51)
    const thought = 'Scanning available operational tools reveals options for managing product execution states versus direct service-level control. Product run commands handle high-level process lifecycles, but service utilities provide granular target management.\n\n';
    const reply = 'Relay can change its own Run command now.';
    const sent = runtime.sessions.send(lead.id, { source: 'user', text: JSON.stringify({ steps: [{ think: thought }, { say: reply }] }) });
    assert.ok(sent.ok);
    await runtime.sessions.settled(lead.id);
    const mine = runtime.journal.listItems(lead.id).filter((item) => item.turnId === (sent.ok ? sent.value.id : '') && (item.kind === 'reasoning' || item.kind === 'assistant_message'));
    assert.deepEqual(mine.map((item) => [item.kind, item.payload.text]), [['reasoning', thought], ['assistant_message', reply]]);
  });

  test('command_run: puts up a card for any one-off operational command, runs only on "Run it", and returns its output (or failure) to Lead', async () => {
    await start();
    commands.seen.length = 0;
    commands.seenCwd.length = 0;
    // Missing folder is refused before any card is created
    const badDir = await call('command_run', { command: 'rm -rf old-cache', summary: 'Delete stale cache files', cwd: 'does-not-exist' });
    assert.equal(badDir.isError, true);
    assert.match(badDir.text, /does not exist/);
    assert.deepEqual(commands.seen, []);

    const card = () => runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question' && item.payload.state === 'open').at(-1) as Item;
    const told = () => runtime.journal.listItems(lead.id).filter((item) => item.kind === 'user_message').map((item) => String(item.payload.text));

    // Calling command_run creates a confirmation card and runs nothing yet
    const asked = await call('command_run', { command: 'docker system prune -f', summary: 'Remove unused Docker images to free disk space.' });
    assert.equal(asked.isError, false, asked.text);
    assert.equal(String(card().payload.title), 'Remove unused Docker images to free disk space?\n\n`docker system prune -f`');
    assert.deepEqual((card().payload.options as { label: string }[]).map((option) => option.label), ['Run it', "Don't run"]);
    assert.equal(lines().at(-1), 'Lead asked you whether to run `docker system prune -f`.');
    await new Promise((resolve) => setTimeout(resolve, 150));
    assert.deepEqual(commands.seen, [], 'nothing runs until the owner clicks "Run it"');

    // Clicking "Don't run" runs nothing and notifies Lead
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: 'no' }).ok);
    await waitFor('refusal notice', () => lines().at(-1) === 'Nothing was done: you chose not to run `docker system prune -f`.');
    assert.deepEqual(commands.seen, []);
    await waitFor('Lead told of refusal', () => told().some((text) => text.includes('The user chose "Don\'t run": nothing was done.')));

    // Clicking "Run it" runs the command in the chosen folder and sends its output back to Lead
    const sub = path.join(repo, 'data-cleanup');
    fs.mkdirSync(sub, { recursive: true });
    commands.rules.push({ when: /docker system prune -f/, code: 0, tail: 'Total reclaimed space: 1.4GB' });
    assert.equal((await call('command_run', { command: 'docker system prune -f', summary: 'Reclaim unused Docker space', cwd: 'data-cleanup' })).isError, false);
    assert.equal(String(card().payload.title), `Reclaim unused Docker space?\n\n\`docker system prune -f\`\nFolder: ${sub}`);
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: 'yes' }).ok);
    await waitFor('command execution', () => commands.seen.includes('docker system prune -f'));
    assert.equal(commands.seenCwd.at(-1), sub);
    await waitFor('success notice', () => lines().at(-1) === 'Ran `docker system prune -f`, as you said.');
    await waitFor('output delivered to Lead', () => told().some((text) => text.includes('The user said "Run it": Ran `docker system prune -f`.') && text.includes('Total reclaimed space: 1.4GB')));

    // A non-zero exit code reports a concise notice and includes the command's failure output for Lead
    commands.rules.push({ when: /bad-repair/, code: 2, tail: 'permission denied on /var/tmp/lock' });
    assert.equal((await call('command_run', { command: 'bad-repair --force', summary: 'Run repair script' })).isError, false);
    assert.ok(runtime.sessions.answer(lead.id, card().itemId, { optionId: 'yes' }).ok);
    await waitFor('failure notice', () => lines().at(-1) === 'Ran `bad-repair --force` did not finish: the command exited with code 2');
    await waitFor('failure output delivered to Lead', () => told().some((text) => text.includes('the command exited with code 2') && text.includes('permission denied on /var/tmp/lock')));
  });
});

suite('Slice scope warnings: files a plan names outside its lanes, and slices too big for one pass', () => {
  const PLAN_WITH = (acceptance: string, tasks = 'Write it') => `## Outcome\n\nsrc/outcome/Only.ts is not checked here.\n\n## Acceptance\n\n- [ ] ${acceptance} (proof: tests)\n\n## Tasks\n\n- [ ] ${tasks}\n\n## Notes\n\nsrc/notes/Ignored.ts\n`;
  const warn = (plan: string, lanes: string[]) => sliceScopeWarnings(planScopeLines(plan), lanes);

  test('an exact path its lanes do not cover is named; its Outcome and other sections are not read', () => {
    const warnings = warn(PLAN_WITH('`src/plan/agentTools.ts` says so', 'Test it in src/plan/leadTools.test.ts'), ['src/plan/agentTools.ts']);
    assert.equal(warnings.length, 1);
    assert.match(warnings[0], /^Its plan names src\/plan\/leadTools\.test\.ts, which is not in its lanes/);
    assert.doesNotMatch(warnings[0], /Only\.ts|Ignored\.ts|agentTools/);
  });

  test('a glob or folder lane covers what is under it', () => {
    assert.deepEqual(warn(PLAN_WITH('src/team/RoutePick.ts picks'), ['src/team/**']), []);
    assert.deepEqual(warn(PLAN_WITH('src/team/RoutePick.ts picks'), ['src/team']), []);
    assert.deepEqual(warn(PLAN_WITH('src/team/RoutePick.ts picks'), ['src/team/*.ts']), []);
    assert.equal(warn(PLAN_WITH('src/team/deep/RoutePick.ts picks'), ['src/team/*.ts']).length, 1);
  });

  test('Relay\'s records, absolute paths, URLs and globs are not project files', () => {
    const plan = PLAN_WITH('Read .relay/milestones/M9/02-x.md and /home/relay/.relay/projects/abc/records/milestones/M9/02-x.md', 'See https://example.com/docs/page.html and src/**/*.ts, version 1.2.3');
    assert.deepEqual(warn(plan, []), []);
  });

  test('more than six concrete files, or both src/ and webview/app/ production code, is a scope to split', () => {
    const six = ['a', 'b', 'c', 'd', 'e', 'f'].map((name) => `src/x/${name}.ts`);
    assert.deepEqual(warn(PLAN_WITH('It works'), six), []);
    assert.deepEqual(warn(PLAN_WITH('It works'), [...six, 'src/x/**']), [], 'a glob is not counted as a file');
    const seven = warn(PLAN_WITH('It works'), [...six, 'src/x/g.ts']);
    assert.equal(seven.length, 1);
    assert.match(seven[0], /^Its lanes list 7 files \(more than 6\): split it into smaller single-purpose slices/);
    const both = warn(PLAN_WITH('It works'), ['src/plan/**', 'webview/app/pages/Board.tsx']);
    assert.equal(both.length, 1);
    assert.match(both[0], /both backend code \(src\/\) and the UI \(webview\/app\/\): split it/);
    assert.deepEqual(warn(PLAN_WITH('It works'), ['src/plan/**', 'webview/app/pages/Board.test.tsx']), [], 'a UI test alone is not UI production code');
  });

  test('a plan whose files all sit in its lanes, at a small size, saves silently', () => {
    assert.deepEqual(warn(PLAN_WITH('`src/plan/PlanService.ts` warns', 'Cover it in src/plan/leadTools.test.ts'), ['src/plan/PlanService.ts', 'src/plan/leadTools.test.ts']), []);
  });

  test('the agent in charge is told to keep slices small and to put callers and tests in lanes before saving', () => {
    assert.match(LEAD_TOOLS_NOTE, /keep each small and single-purpose \(one page or one subsystem/);
    assert.match(LEAD_TOOLS_NOTE, /callers, consumers and tests of what it changes and put them in its lanes/);
  });
});

// (the pure rules of the tiers: src/team/ModelTiers.test.ts)
modelTiersSuite();

suite('Global model tiers: settings and agent files', () => {
  test('settings: the tiers persist as three ordered pools with their efforts, read back cleaned; unset, the shipped pools', () => {
    const shipped = 'Claude Code/haiku, Antigravity/gemini-4-hydrogen|Claude Code/opus, Antigravity/gemini-4-argon|Claude Code/fable, Antigravity/gemini-4-carbon'.split('|');
    assert.deepEqual([DEFAULTS['modelTiers.fast'], DEFAULTS['modelTiers.standard'], DEFAULTS['modelTiers.deep'], DEFAULTS['modelTiers.fastEffort'], DEFAULTS['modelTiers.standardEffort'], DEFAULTS['modelTiers.deepEffort']], [...shipped, 'low', 'medium', 'high']);
    // (package.json ships the same pools as DEFAULTS)
    const manifest = (JSON.parse(fs.readFileSync(path.join(process.cwd(), 'package.json'), 'utf8')) as { contributes: { configuration: { properties: Record<string, { default?: unknown }> } } }).contributes.configuration.properties;
    assert.deepEqual(['fast', 'standard', 'deep'].map((tier) => manifest[`relay.modelTiers.${tier}`].default), shipped);
    const fresh = { fast: ['Claude Code/haiku', 'Antigravity/gemini-4-hydrogen'], standard: ['Claude Code/opus', 'Antigravity/gemini-4-argon'], deep: ['Claude Code/fable', 'Antigravity/gemini-4-carbon'], effort: { fast: 'low', standard: 'medium', deep: 'high' } };
    assert.deepEqual(readSettings(() => undefined).modelTiers(), fresh);
    // (an install that never set tiers inherits them; a pool the owner stored as '' stays empty, and all three empty: none)
    assert.deepEqual(readSettings((key) => (key === 'modelTiers.fastEffort' ? 'medium' : undefined)).modelTiers(), { ...fresh, effort: { ...fresh.effort, fast: 'medium' } });
    assert.deepEqual(readSettings((key) => (key === 'modelTiers.standard' ? '' : undefined)).modelTiers(), { ...fresh, standard: [] });
    assert.equal(readSettings((key) => (key.startsWith('modelTiers.') && !key.endsWith('Effort') ? '' : undefined)).modelTiers(), undefined);
    const stored: Record<string, unknown> = { 'modelTiers.fast': ' Claude Code/haiku, , claude code/HAIKU, Antigravity/gemini-4-hydrogen ', 'modelTiers.standard': '', 'modelTiers.deep': 'Claude Code/fable', 'modelTiers.deepEffort': 'HIGH', 'modelTiers.fastEffort': 'turbo' };
    const read = readSettings((key) => stored[key]);
    assert.deepEqual(read.modelTiers(), { fast: ['Claude Code/haiku', 'Antigravity/gemini-4-hydrogen'], standard: [], deep: ['Claude Code/fable'], effort: { fast: 'low', standard: 'medium', deep: 'high' } });
    // (the knowledge-upkeep settings are read as set; with none, the tiers decide in upkeepRunsOnTiers)
    assert.deepEqual([read.quickRunsOn(), read.deepRunsOn()], ['', '']);
    stored['knowledge.quickRunsOn'] = 'Antigravity/gemini-4-hydrogen@medium';
    assert.equal(read.quickRunsOn(), 'Antigravity/gemini-4-hydrogen@medium');
  });

  test('Lead is told the six tier keys and their form in project_setting_set, and agent_save takes a tier', () => {
    const tool = TOOLS.find((one) => one.name === 'project_setting_set');
    for (const key of ['modelTiers.fast', 'modelTiers.standard', 'modelTiers.deep', 'modelTiers.fastEffort', 'modelTiers.standardEffort', 'modelTiers.deepEffort']) {
      assert.ok(tool?.description.includes(key), `${key} is not named`);
    }
    assert.ok(!tool?.description.includes('effortFollowsSize'));
    assert.match(tool?.description ?? '', /"Claude Code\/haiku, Antigravity\/gemini-4-hydrogen", or "none" to empty the pool\) and modelTiers\.fastEffort, modelTiers\.standardEffort and modelTiers\.deepEffort \(low, medium, high\)/);
    const shape = TOOLS.find((one) => one.name === 'agent_save')?.input.shape ?? {};
    assert.ok('tier' in shape && 'effort' in shape);
    assert.deepEqual(['runs_on', 'model', 'fallbacks'].filter((key) => key in shape), []);
  });
});

// (where a chat runs on the tiers, and agent files' tiers: src/plan/tierRouting.test.ts)

suite('Lead\'s ai_tools list: each usage limit as the Subscriptions page shows it', () => {
  const now = new Date(2026, 11, 5, 17, 0).getTime();
  const row = (label: string, usedPercent: number, resetsAt: number | null) => ({ runnerKind: 'claude', label, usedPercent, resetsAt, status: null, updatedAt: now });
  const tool = { name: 'Claude Code', kind: 'claude', working: 0, models: [], modelsState: 'unknown', version: { kind: 'own', current: '2.1.0', available: null } };
  const list = async (limits: ReturnType<typeof row>[]) =>
    (await leadActions({ sessions: { onRuntimeAnswer: () => undefined } } as never, {} as never, () => undefined, { subs: { list: () => [{ ...tool, limits }] as never, update: async () => undefined, readModels: async () => undefined, remove: async () => undefined } }, () => '', () => undefined).aiTools({ sessionId: 's' } as never, { do: 'list' })) as { said: string };

  test('a limit with a known reset says when it starts again, its date and time and how long from now', () => {
    assert.equal(limitSaid(row('Weekly limit', 32.4, new Date(2026, 11, 11, 16, 59).getTime()), now), 'Weekly limit 32%, starts again Fri 11 Dec 16:59 (in 5 days 23 h)');
    assert.equal(limitSaid(row('Five-hour limit', 80, now + (3 * 60 + 20) * 60000), now), 'Five-hour limit 80%, starts again Sat 5 Dec 20:20 (in 3 h 20 min)');
    assert.equal(limitSaid(row('Five-hour limit', 80, now + 12 * 60000), now), 'Five-hour limit 80%, starts again Sat 5 Dec 17:12 (in 12 min)');
    assert.equal(limitSaid(row('Five-hour limit', 100, now - 60000), now), 'Five-hour limit 100%, starts again Sat 5 Dec 16:59 (now)');
  });

  test('ai_tools list words each limit so; one with no known reset is worded as before', async () => {
    const later = Date.now() + 2 * 86400000 + 3 * 3600000;
    const { said } = await list([row('Weekly limit', 32, later), row('Five-hour limit', 7, null)]);
    assert.equal(said, `- Claude Code (claude): 2.1.0; 0 at work; models unknown; usage ${limitSaid(row('Weekly limit', 32, later))}, Five-hour limit 7%`);
    assert.match(said, /Weekly limit 32%, starts again \w{3} \d{1,2} \w{3} \d{2}:\d{2} \(in 2 days 3 h\)/);
  });
});
