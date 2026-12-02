import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { useStoredPlans } from '../roadmap/PlanFiles';
import type { CommandRunner } from '../runtime/commands/CommandRunner';
import { NodeGitRunner } from '../runtime/git/Git';
import { runRecipeProblem } from '../runtime/product/ProductRuns';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { countsSaid, didLines, foundOf, nextStepOf, provingSteps } from '../shared/adding';
import type { AddingView, Look } from '../shared/contracts/adding';
import { SIDE_REQUESTS } from '../shared/contracts/slices';
import { readSettings } from '../shared/settings';
import { addingHost, ADDED_NOTE } from './adding';
import { lookAt, planFileOf, runOf } from './look';
import { createPlan, type PlanEnv } from './PlanService';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const PLAN = [
  '# tiktok implementation plan',
  '',
  '## Earlier plan (2026-11-06, superseded)',
  '',
  '### Phase 1: Old start',
  '',
  '- [ ] Something that no longer counts',
  '',
  '## Production plan (2026-11-17)',
  '',
  '### Phase 1: Safety fixes',
  '',
  'Goal: Nothing the workers do can lose a post.',
  '',
  '- [ ] Pin the account',
  '- [ ] Retry the upload',
  '',
  '### Phase 2: Worker split',
  '',
  'Split the one worker into a scheduler and an uploader.',
  '',
  '- [ ] Scheduler',
  '- [ ] Uploader',
  '- [ ] Hand-over between them',
  '',
].join('\n');

const MAKEFILE = [
  '.PHONY: dev dev-down migrate test help',
  '',
  'help:',
  '\t@echo "Configure .secrets first, then make migrate"',
  '',
  'dev: ## starts its 3 services',
  '\tdocker compose up -d',
  '',
  'dev-down: ## stops them',
  '\tdocker compose down',
  '',
  'migrate: ## updates the database',
  '\tdocker compose exec backend alembic upgrade head',
  '',
  'test:',
  '\tdocker compose -f docker-compose.test.yml run --rm tests',
  '',
].join('\n');

const COMPOSE = [
  'name: tiktok-dev',
  'services:',
  '  db:',
  '    image: postgres:16',
  '  backend:',
  '    build: ./backend',
  '    ports:',
  '      - "${DEV_BACKEND_PORT:-8001}:8000"',
  '    secrets:',
  '      - api_key',
  '  frontend:',
  '    build: ./frontend',
  '    ports:',
  '      - "${DEV_FRONTEND_PORT:-5175}:5173"',
  'secrets:',
  '  api_key:',
  '    file: ./.secrets/api_key',
  '',
].join('\n');

/** Every file of a folder, by its path, with a hash of what it holds: the same before and after means nothing was written. */
function snapshot(dir: string, withGit: boolean): Record<string, string> {
  const out: Record<string, string> = {};
  const walk = (at: string) => {
    for (const entry of fs.readdirSync(path.join(dir, at), { withFileTypes: true })) {
      const rel = path.join(at, entry.name);
      if (entry.name === '.git' && !withGit) {
        continue;
      }
      if (entry.isDirectory()) {
        walk(rel);
      } else {
        out[rel] = createHash('sha1').update(fs.readFileSync(path.join(dir, rel))).digest('hex');
      }
    }
  };
  walk('');
  return out;
}

/** The project's commands, scripted: each run takes the next answer, and says a line of output as it goes. */
class Commands implements CommandRunner {
  ran: string[] = [];
  answer: (command: string) => { code: number; tail?: string } = () => ({ code: 0 });
  async run(input: Parameters<CommandRunner['run']>[0]) {
    this.ran.push(input.command);
    const result = this.answer(input.command);
    input.onOutput?.(`${input.command}: working\n${result.tail ?? `${input.command} done`}\n`);
    return { code: result.code, timedOut: false, tail: result.tail ?? '' };
  }
}

/**
 * Adding an existing project (the owner, 2026-11-30, docs/design/mockups/add-project.html), on a repository shaped like
 * tiktok: compose with its own `name:`, a Makefile with dev, migrate and test, a frontend part, `.env` and `.secrets/`,
 * a CI workflow and a plan file.
 */
suite('Adding an existing project', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  let commands: Commands;
  let shownText: string[];
  let removed: string[];
  let built: string[];
  let leadSays: (text: string) => string | undefined;
  const stops: (() => void)[] = [];
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const write = (file: string, text: string, root = repo) => (fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true }), fs.writeFileSync(path.join(root, file), text));
  const team: Look['team'] = [
    { name: 'Lead', runner: 'Claude Code', model: 'Fable 5.2' },
    { name: 'Coder', runner: 'Claude Code', model: 'Opus 5.5' },
    { name: 'Reviewer', runner: 'Antigravity', model: 'Gemini 4 Neon' },
  ];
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
      showText: async (text) => void shownText.push(text),
      onDispose: (stop) => void stops.push(stop),
    };
  };
  /** The engine of a project the owner has just picked, with its baseline waiting for "Add". */
  const start = async () => {
    runtime = await world.start();
    (runtime as unknown as { askAside: (deps: unknown, folder: string, text: string) => Promise<string | undefined> }).askAside = async (_deps, _folder, text) => leadSays(text);
    await runtime.newCore.decideDefault(repo, true, true);
    const planEnv = env(repo);
    const plan = createPlan(planEnv, runtime, () => undefined);
    plan.movePlan();
    const host = addingHost({ env: planEnv, runtime, plan, tell: () => undefined, removeProject: (said) => void removed.push(said), tools: () => ['Claude Code', 'Antigravity'], team: () => team, buildTopic: async (topic) => void built.push(topic.name) });
    host.watch();
    return { host, plan };
  };

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    commands = new Commands();
    world.commands = commands;
    shownText = [];
    removed = [];
    built = [];
    leadSays = () => undefined;
    fs.mkdirSync(path.join(world.dir, 'tiktok'));
    repo = fs.realpathSync(path.join(world.dir, 'tiktok'));
    records = path.join(fs.realpathSync(world.dir), 'records');
    fs.mkdirSync(records);
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    write('.gitignore', '.env\n.secrets/\nnode_modules/\n');
    write('docker-compose.yml', COMPOSE);
    write('docker-compose.test.yml', 'services:\n  tests:\n    build: ./backend\n');
    write('Makefile', MAKEFILE);
    write('frontend/package.json', JSON.stringify({ name: 'frontend', scripts: { dev: 'vite', test: 'vitest run' }, dependencies: { vue: '3.5.0' } }));
    write('frontend/package-lock.json', '{}');
    write('frontend/vitest.config.ts', 'export default {};\n');
    write('.github/workflows/ci.yml', 'name: Offline Docker checks\non: push\njobs:\n  check:\n    runs-on: ubuntu-latest\n    steps:\n      - run: make install\n      - run: make check\n');
    write('IMPLEMENTATION_PLAN.md', PLAN);
    write('README.md', '# tiktok\n');
    write('AGENTS.md', '# Agents\n');
    write('docs/overview.md', '# Overview\n');
    write('docs/platform/workers.md', '# Workers\n');
    write('docs/platform/signer.md', '# Signer\n');
    write('docs/frontend/ux.md', '# UX\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'tiktok as it is');
    // (what git keeps out: the env file and the secrets a build copy needs, with what nobody may read)
    write('.env', 'DEV_FRONTEND_PORT=5175\nAPI_TOKEN=never-read-this\n');
    write('.secrets/api_key', 'never-read-this-either\n');
  });
  teardown(async () => {
    stops.splice(0).forEach((stop) => stop());
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useStoredPlans(undefined);
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('the look finds how it runs (Guessed: two Makefile targets put together), how it is tested, what a copy needs, git, CI, docs and plan; it never writes in the folder, and never reads an env file', async () => {
    const before = snapshot(repo, true);
    const read: string[] = [];
    // (the module itself, which every file's import reads through: every file read is seen)
    // eslint-disable-next-line @typescript-eslint/no-require-imports
    const real = require('node:fs') as { readFileSync: (...args: unknown[]) => unknown; promises: { readFile: (...args: unknown[]) => unknown } };
    const sync = real.readFileSync;
    const promised = real.promises.readFile;
    real.readFileSync = (file: unknown, ...rest: unknown[]) => (read.push(String(file)), sync(file, ...rest));
    real.promises.readFile = (file: unknown, ...rest: unknown[]) => (read.push(String(file)), promised(file, ...rest));
    const reports: number[] = [];
    let look: Look;
    try {
      look = await lookAt(repo, { git: new NodeGitRunner(), tools: () => ['Claude Code'], team: () => team, report: (rows) => void reports.push(rows.filter((row) => row.state === 'done').length) });
    } finally {
      real.readFileSync = sync;
      real.promises.readFile = promised;
    }
    assert.ok(read.some((file) => file.endsWith('docker-compose.yml')), 'the reads were seen');
    assert.deepEqual(snapshot(repo, true), before, 'nothing in the folder, its .git included, was written');
    assert.deepEqual(read.filter((file) => /\.env$|\.secrets/.test(file)), [], 'an env file or a secret is named, never read');
    // (the rows report as each finishes)
    assert.deepEqual([...new Set(reports)], [0, 1, 2, 3, 4, 5, 6]);
    assert.equal(look.compose[0].name, 'tiktok-dev');
    assert.deepEqual(look.compose[0].ports.map((one) => [one.service, one.port, one.variable]), [['backend', 8001, 'DEV_BACKEND_PORT'], ['frontend', 5175, 'DEV_FRONTEND_PORT']]);
    assert.deepEqual(look.compose[0].secrets, ['.secrets/api_key']);
    assert.equal(look.compose[0].data, 'db');
    assert.deepEqual(look.env, ['.env']);
    assert.deepEqual(look.test, { command: 'make test', from: 'makefile', compose: 'docker-compose.test.yml', config: ['frontend/vitest.config.ts'] });
    assert.deepEqual(look.copies.install, ['npm --prefix frontend ci']);
    assert.deepEqual({ ...look.git, remoteUrl: null }, { repo: true, branch: 'main', changed: 0, remote: null, remoteUrl: null, ahead: null, behind: null });
    assert.deepEqual(look.ci, [{ file: '.github/workflows/ci.yml', name: 'Offline Docker checks', runs: ['make install', 'make check'] }]);
    assert.deepEqual(look.docs.plan?.milestones.map((one) => [one.title, one.goal, one.tasks]), [['Safety fixes', 'Nothing the workers do can lose a post.', 2], ['Worker split', 'Split the one worker into a scheduler and an uploader.', 3]]);
    assert.deepEqual(look.docs.topics.map((topic) => topic.name), ['project', 'frontend', 'platform']);
    const run = runOf(look);
    assert.deepEqual([run.state, run.start, run.stop, run.url], ['guessed', 'make dev && make migrate', 'make dev-down', 'http://localhost:5175']);
    const items = foundOf({ name: 'tiktok', look, run, plan: 'in' });
    assert.deepEqual(items.map((item) => [item.id, item.state]), [['run', 'guessed'], ['test', 'found'], ['copies', 'found'], ['git', 'found'], ['plan', 'found'], ['knowledge', 'found'], ['team', 'found']]);
    assert.equal(countsSaid(items), '6 found, 1 guessed, nothing needs you');
    assert.match(items[0].text[0], /From its Makefile: `make dev` starts its 3 services, `make migrate` updates the database and `make dev-down` stops them\. It answers at \*\*localhost:5175\*\* \(`DEV_FRONTEND_PORT` in `\.env`\)\. Its data is in the \*\*db\*\* service\./);
    assert.match(items[0].why ?? '', /^Guessed: its Makefile says “Configure \.secrets first, then make migrate”, so the start is two of its targets put together\.$/);
    assert.match(items[4].text[0], /\*\*2 phases and 5 tasks\*\*: they become 2 milestones, none started; Lead plans each into slices when you ask\. “Earlier plan \(2026-11-06, superseded\)” is left out\./);
    // (a folder with no compose file, Makefile or script that starts it: Needs you, and Lead may be asked)
    assert.equal(runOf({ compose: [], make: [], makeNotes: [] }).state, 'needs');
  });

  test('the plan brings in its milestones only: titles and goals, never a slice per task', async () => {
    const plan = planFileOf('IMPLEMENTATION_PLAN.md', PLAN);
    assert.deepEqual(plan.left, ['Earlier plan (2026-11-06, superseded)']);
    assert.equal(plan.tasks, 5);
    const { host, plan: service } = await start();
    await host.begin();
    assert.equal(host.get()?.stage, 'found');
    assert.equal((await host.act('add')).problem, null);
    const milestones = service.get().milestones.filter((one) => one.id !== SIDE_REQUESTS.id);
    assert.deepEqual(milestones.map((one) => [one.title, one.slices.length]), [['Safety fixes', 0], ['Worker split', 0]]);
    assert.equal(host.get()?.brought, 2);
    assert.equal(fs.readFileSync(path.join(repo, 'IMPLEMENTATION_PLAN.md'), 'utf8'), PLAN, 'the file stays as it is');
  });

  test('the owner\'s changes are checked as the Run page\'s recipe is, and saved in Relay\'s records, never the folder; "Leave it out" brings nothing in', async () => {
    assert.equal(runRecipeProblem({ start: '', stop: 'x' }), 'Say how it is started.');
    assert.equal(runRecipeProblem({ start: 'make dev', stop: 'make dev-down', url: 'localhost:5175' }), 'The address must be a web address, like http://localhost:3000.');
    assert.match(runRecipeProblem({ start: 'make dev\nmake migrate', stop: 'x' }) ?? '', /one line/);
    const { host, plan } = await start();
    await host.begin();
    assert.equal((await host.act('run-save', { start: 'make dev', stop: '', url: '' })).problem, 'Say how it is stopped.');
    assert.equal((await host.act('run-save', { start: 'make up', stop: 'make down', url: 'ftp://x' })).problem, 'The address must be a web address, like http://localhost:3000.');
    assert.equal(host.get()?.run?.state, 'guessed', 'a refused change changes nothing');
    assert.equal((await host.act('run-save', { start: 'make up', stop: 'make down', url: 'http://localhost:5175' })).problem, null);
    const run = host.get()?.run;
    assert.deepEqual([run?.state, run?.by, run?.changed], ['found', 'owner', true]);
    assert.deepEqual(foundOf(host.get() as AddingView)[0].text, ['Starts with `make up`, stops with `make down`, at **localhost:5175**. Its data is in the **db** service.', 'Changed by you.']);
    await host.act('plan-out');
    const before = snapshot(repo, false);
    assert.equal((await host.act('add')).problem, null);
    assert.deepEqual(JSON.parse(fs.readFileSync(path.join(records, 'run.json'), 'utf8')), { start: 'make up', stop: 'make down', url: 'http://localhost:5175' }, 'checked by the owner: no guess');
    assert.equal(plan.get().milestones.filter((one) => one.id !== SIDE_REQUESTS.id).length, 0);
    await runtime.newCore.settled();
    assert.deepEqual(snapshot(repo, false), before, 'adding wrote nothing in the folder');
  });

  test('proving it is the baseline, step by step: a copy, what it needs, its install and its tests, each with its time and latest line; then the note says what Relay did, with the one next step', async () => {
    const { host } = await start();
    await host.begin();
    await host.act('run-ok');
    await host.act('add');
    assert.equal(host.get()?.stage, 'proving');
    assert.equal(JSON.parse(fs.readFileSync(path.join(records, 'run.json'), 'utf8')).guessed, undefined, '"Looks right" made it checked');
    await waitFor('adding to be done', () => host.get()?.stage === 'done');
    const baseline = runtime.newCore.baselineOf(repo);
    assert.deepEqual(baseline?.steps?.map((one) => [one.step, one.state]), [['copy', 'done'], ['give', 'done'], ['install', 'done'], ['test', 'done']]);
    assert.ok(baseline?.steps?.every((one) => typeof one.ms === 'number'));
    assert.equal(baseline?.steps?.find((one) => one.step === 'install')?.line, 'npm --prefix frontend ci done');
    assert.equal(baseline?.steps?.find((one) => one.step === 'test')?.line, 'make test done');
    const rows = provingSteps(baseline, Date.now());
    assert.deepEqual(rows.map((row) => [row.name, row.shown]), [['Make a fresh copy of main', null], ['Give it what it needs', null], ['Install', 'npm --prefix frontend ci'], ['Run its tests', 'make test']]);
    assert.match(rows[1].sub ?? '', /`\.env` copied with the copy’s own ports/);
    assert.deepEqual(built, ['project', 'frontend', 'platform'], 'its knowledge is built, topic by topic, in the background');
    await waitFor('the note to say every topic is built', () => !!runtime.projectChats.notes(repo).find((note) => note.id === ADDED_NOTE)?.lines?.some((line) => /Knowledge was built from its docs: 3 topics/.test(line.text)));
    const note = runtime.projectChats.notes(repo).find((one) => one.id === ADDED_NOTE);
    assert.equal(note?.head, 'What Relay did');
    assert.deepEqual(note?.lines?.map((line) => line.text.replace(/ in \d+ s/, ' in N s')), ['Added tiktok. Nothing was written in its folder.', `It can be built: installs and its tests pass in N s (\`make test\`, on main at ${baseline?.commit}).`, 'Knowledge was built from its docs: 3 topics.', 'Plan brought in from `IMPLEMENTATION_PLAN.md`: 2 milestones, none started.']);
    assert.deepEqual(note?.actions.map((action) => action.label), ['Plan with Lead']);
    assert.equal(note?.hint, 'Lead plans M1 Safety fixes into slices you can build.');
    // (each topic was made in Relay's records, never in the folder)
    assert.ok(fs.existsSync(path.join(records, 'knowledge', 'platform', 'README.md')));
    assert.ok(!fs.existsSync(path.join(repo, '.relay')));
  });

  test('a start Relay guessed is marked so; its first Run that fails says so on the Run page, and one that works is a guess no longer', async () => {
    const { host } = await start();
    await host.begin();
    await host.act('add');
    assert.equal(JSON.parse(fs.readFileSync(path.join(records, 'run.json'), 'utf8')).guessed, true);
    await runtime.newCore.settled();
    // (a start of more than one part runs as one command, each part marked: `make dev` is in it)
    commands.answer = (command) => (/(^|&& )make dev( |$)/.test(command) ? { code: 2, tail: 'no such service: web' } : { code: 0 });
    await runtime.product.start(repo, 'main');
    assert.match(runtime.product.view(repo).run?.reason ?? '', /^Relay guessed how it starts, and that did not work: Run make dev failed: no such service: web\. Lead is asked to correct it$/);
    commands.answer = () => ({ code: 0 });
    await runtime.product.start(repo, 'main');
    assert.equal(runtime.product.guessed(repo), false);
  });

  test('tests that fail: Lead reads the output first; the three buttons do what they say', async () => {
    leadSays = (text) => (/did not pass/.test(text) ? 'One test expects another error than the code gives; it is the project, not this computer.\n\nMore.' : undefined);
    commands.answer = (command) => (command === 'make test' ? { code: 2, tail: 'FAILED backend/tests/unit/test_vault.py::test_unpinned\n1 failed, 1566 passed' } : { code: 0 });
    const { host, plan } = await start();
    await host.begin();
    await host.act('add');
    await waitFor('the check to fail', () => host.get()?.stage === 'failed');
    await waitFor('what Lead found', () => !!host.get()?.lead);
    assert.equal(host.get()?.lead, 'One test expects another error than the code gives; it is the project, not this computer.');
    const baseline = runtime.newCore.baselineOf(repo);
    assert.deepEqual(baseline?.steps?.map((one) => one.state), ['done', 'done', 'done', 'bad']);
    assert.equal(baseline?.steps?.at(-1)?.line, '1 failed, 1566 passed');
    // Open the output: the end of what failed, to read
    assert.equal((await host.act('output')).problem, null);
    assert.match(shownText[0], /1 failed, 1566 passed/);
    // Let Lead fix it as a first slice: the one slice let through while the check fails
    assert.equal((await host.act('fix-slice')).problem, null);
    const fix = plan.get().milestones.find((one) => one.id === SIDE_REQUESTS.id)?.slices.find((slice) => /pass its tests/.test(slice.title));
    assert.ok(fix, 'a Side Request that fixes the tests');
    assert.equal(runtime.newCore.holds(repo, fix.specPath), undefined, 'it may build while the check fails');
    assert.equal(host.get()?.stage, 'ended');
  });

  test('adding supports test-save in found stage, and retry and cancel in failed stage', async () => {
    let failTest = true;
    commands.answer = (command) => (command === 'npm run check' && failTest ? { code: 1, tail: 'still failing' } : { code: 0 });
    const { host } = await start();
    await host.begin();
    assert.equal(host.get()?.stage, 'found');
    assert.deepEqual(await host.act('test-save', { command: 'npm run check' }), { problem: null });
    assert.equal(host.get()?.look.test?.command, 'npm run check');
    assert.match(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), /^check-command: npm run check$/m);
    await host.act('add');
    await waitFor('the check to fail', () => host.get()?.stage === 'failed');
    // Retry re-runs baseline and transitions to done once fixed
    failTest = false;
    assert.deepEqual(await host.act('retry'), { problem: null });
    await waitFor('retry to pass', () => host.get()?.stage === 'done');
  });

  test('cancel is allowed in failed stage too', async () => {
    commands.answer = (command) => (command === 'make test' ? { code: 2, tail: '1 failed' } : { code: 0 });
    const { host } = await start();
    await host.begin();
    await host.act('add');
    await waitFor('the check to fail', () => host.get()?.stage === 'failed');
    const cancelled = await host.act('cancel');
    assert.equal(cancelled.problem, null);
    assert.equal(host.get(), null);
    assert.equal(removed.length, 1);
  });

  test('"Add it anyway, without tests" sets the check command to none, and says so', async () => {
    commands.answer = (command) => (command === 'make test' ? { code: 2, tail: '1 failed' } : { code: 0 });
    const { host } = await start();
    await host.begin();
    await host.act('add');
    await waitFor('the check to fail', () => host.get()?.stage === 'failed');
    const said = await host.act('no-tests');
    assert.match(said.said ?? '', /merged with no tests run/);
    assert.match(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), /^check-command: none$/m);
    await waitFor('adding to be done', () => host.get()?.stage === 'done');
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'no_tests');
    await waitFor('the note', () => !!runtime.projectChats.notes(repo).find((note) => note.id === ADDED_NOTE));
    assert.ok(runtime.projectChats.notes(repo).find((note) => note.id === ADDED_NOTE)?.lines?.some((line) => line.text === 'It can be built, without tests: its builds are merged with no tests run, until you give it a test command.'));
  });

  test('its baseline waits for "Add"; Cancel takes it off the list with nothing changed', async () => {
    const { host } = await start();
    await host.begin();
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(runtime.newCore.baselineOf(repo), undefined, 'not checked before the owner said Add');
    assert.equal(runtime.newCore.due(repo), false);
    const before = snapshot(repo, true);
    assert.deepEqual(await host.act('cancel'), { problem: null, said: 'tiktok was taken off Relay’s list. Nothing in its folder changed.' });
    assert.deepEqual(removed, ['tiktok was taken off Relay’s list. Nothing in its folder changed.']);
    assert.equal(host.get(), null);
    assert.deepEqual(snapshot(repo, true), before);
  });

  test('deployment compose files, unreadable compose configs, blank test/run clears, and multiline CI blocks are handled cleanly', async () => {
    // 1. docker-compose.server.yml / docker-compose.prod.yml are not treated as local dev run recipes
    assert.equal(
      runOf({
        compose: [
          { file: 'docker-compose.server.yml', name: null, services: ['relay-server'], ports: [], secrets: [], data: null },
          { file: 'docker-compose.prod.yml', name: null, services: ['web'], ports: [], secrets: [], data: null },
        ],
        make: [],
        makeNotes: [],
      }).state,
      'needs',
    );

    // 2. Multiline CI YAML block scalars (run: |, run: |-, run: >-) never leak literal "|" or ">" as commands
    fs.rmSync(path.join(repo, 'Makefile'));
    fs.rmSync(path.join(repo, 'docker-compose.yml'));
    write(
      'docker-compose.yml',
      'services:\n  app:\n    image: node:22\n    env_file:\n      - /etc/relay/server.env\n',
    );
    write(
      '.github/workflows/ci.yml',
      'name: CI\non: push\njobs:\n  test:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm ci\n      - run: |\n          git config --global user.name "CI"\n          npm test\n      - run: >-\n          echo done\n',
    );
    git('add', '-A');
    git('commit', '-q', '-m', 'unreadable compose and multiline ci');

    // Simulate `docker compose config -q` failing because /etc/relay/server.env does not exist
    commands.answer = (command) =>
      command.includes('config -q')
        ? { code: 1, tail: 'env file /etc/relay/server.env not found: stat /etc/relay/server.env: no such file or directory' }
        : { code: 0 };

    const { host } = await start();
    await host.begin();
    const view = host.get() as AddingView;
    assert.equal(view.stage, 'found');
    assert.equal(view.run?.state, 'needs', 'an unreadable compose file is downgraded to needs during look, never falsely marked found');
    assert.deepEqual(view.look.ci, [{ file: '.github/workflows/ci.yml', name: 'CI', runs: ['npm ci'] }]);

    // 3. Clearing test-save with blank string sets check-command: none (matching the UI help text)
    assert.deepEqual(await host.act('test-save', { command: '' }), { problem: null });
    assert.equal(host.get()?.look.test?.command, null);
    assert.match(fs.readFileSync(path.join(records, 'rules.md'), 'utf8'), /^check-command: none$/m);

    // 4. Setting a valid run command and then clearing it with run-save resets cleanly to needs
    assert.deepEqual(await host.act('run-save', { start: 'npm start', stop: 'npm stop', url: '' }), { problem: null });
    assert.equal(host.get()?.run?.state, 'found');
    assert.deepEqual(await host.act('run-save', { start: '', stop: '', url: '' }), { problem: null });
    assert.equal(host.get()?.run?.state, 'needs');

    // 5. Clicking Add succeeds cleanly without blowing up on docker-compose.yml
    assert.deepEqual(await host.act('add'), { problem: null });
    await waitFor('adding to finish after downgrading unreadable compose', () => host.get()?.stage === 'done');
  });

  test('resume self-heals a stale persisted invalid run recipe in found stage', async () => {
    fs.rmSync(path.join(repo, 'Makefile'));
    commands.answer = (command) =>
      command.includes('config -q')
        ? { code: 1, tail: 'env file /etc/relay/server.env not found' }
        : { code: 0 };
    const { host } = await start();
    await host.begin();
    // Simulate a legacy persisted view from before the fix that stored docker-compose.server.yml as found
    const current = host.get() as AddingView;
    const stale: AddingView = {
      ...current,
      stage: 'found',
      run: { state: 'found', start: 'docker compose -f docker-compose.server.yml up -d', stop: 'docker compose -f docker-compose.server.yml down', url: '', why: null, by: 'files', changed: false },
    };
    const stateMap = new Map<string, unknown>([['relay.adding', stale]]);
    const planEnv = env(repo);
    planEnv.state = { get: (k) => stateMap.get(k) as never, set: (k, v) => void stateMap.set(k, v) };
    const plan = createPlan(planEnv, runtime, () => undefined);
    const resumed = addingHost({ env: planEnv, runtime, plan, tell: () => undefined, removeProject: () => undefined, tools: () => ['Claude Code'], team: () => team, buildTopic: async () => undefined });
    await resumed.resume();
    assert.equal(resumed.get()?.run?.state, 'needs', 'resume downgrades stale unreadable compose recipe to needs');
    assert.deepEqual(await resumed.act('add'), { problem: null });
  });

  test('the next step on Done: "Start the first slice" when the first milestone has slices, else "Plan with Lead"; a roadmap with no milestone, a roadmap', () => {
    const slice = { specPath: '.relay/milestones/m1/01-pin.md', title: 'Pin the account' };
    assert.deepEqual(nextStepOf([{ id: 'm1', title: 'Safety fixes', tag: 'M1', status: 'active', slices: [slice] }]), { kind: 'slice', label: 'Start the first slice', hint: 'Relay builds M1 Safety fixes’s first slice, Pin the account.', specPath: slice.specPath });
    assert.equal(nextStepOf([{ id: 'm0', title: 'Done', status: 'shipped', slices: [slice] }, { id: 'm1', title: 'Safety fixes', tag: 'M1', status: 'active', slices: [] }]).label, 'Plan with Lead');
    assert.equal(nextStepOf([{ id: SIDE_REQUESTS.id, title: 'Side Requests', slices: [slice] }]).label, 'Plan a roadmap with Lead');
    assert.deepEqual(didLines({ name: 'x', baseline: null, plan: 'out', planFile: 'PLAN.md', brought: null, knowledge: { topics: ['a', 'b'], done: 1 }, withoutTests: false }), [
      { text: 'Added x. Nothing was written in its folder.', working: false },
      { text: 'Knowledge is being built in the background: 1 of 2 topics.', working: true },
      { text: 'Plan left out: `PLAN.md` can be brought in later.', working: false },
    ]);
  });
});
