import * as assert from 'node:assert';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import type { RefreshRule, RunRecipe } from '../../shared/contracts/product';
import { BUSY_EXIT, globMatches, parseRefresh, REFRESH_WAITS_LINE, refreshText, refusedAsBusy, reloadsByItself, rulesMatching, sliceLabel } from '../../shared/refresh';
import type { CommandRunner } from '../commands/CommandRunner';
import { recordsRoot } from '../records';
import { StoreCore } from '../store/StoreCore';
import { ProductRefresh, REFRESH_ASK } from './ProductRefresh';
import { ProductRuns, REFRESH_CUT_SHORT } from './ProductRuns';

const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

/** wan-editor's case: the Blender daemons and the physics container load their Python once, at start. */
const RULES: RefreshRule[] = [
  { when: 'backend/scripts/*.py', run: 'scripts/dev/reload-daemons.sh --rebuild', what: 'reloaded the Blender daemons' },
  { when: ['backend/scripts/*.py', 'physics/**'], restart: ['physics'] },
];

suite('Run: the running product is brought up to date by itself after a merge (the recipe\'s refresh)', function () {
  this.timeout(20_000);
  let tmp: string;
  let project: string;
  let core: StoreCore;
  let runs: ProductRuns;
  let refresh: ProductRefresh;
  let calls: string[];
  let up: boolean;
  let fails: Set<string>;
  /** What a failing command prints: the reload script's own refusal while jobs run, unless a test says otherwise. */
  let failTail: string;
  let timing: { settleMs: number; answerMs: number; busyRetryMs?: number; busyForMs?: number };
  let slow: Map<string, number>;
  let said: { id: string; text: string }[];
  let events: { runId: string; ok: boolean; text: string }[];
  let leadAsked: string[];
  let read: string[];
  const state = new Map<string, unknown>();

  const recipe = (value: Partial<RunRecipe>) => {
    fs.mkdirSync(recordsRoot(project), { recursive: true });
    fs.writeFileSync(path.join(recordsRoot(project), 'run.json'), JSON.stringify({ start: 'docker compose up -d', stop: 'docker compose down', url: 'http://localhost:5174', ...value }));
  };
  const commands: CommandRunner = {
    run: async ({ command }) => {
      calls.push(command);
      const wait = [...slow].find(([part]) => command.includes(part))?.[1];
      if (wait) {
        await sleep(wait);
      }
      if ([...fails].some((part) => command.includes(part))) {
        return { code: 1, timedOut: false, tail: failTail };
      }
      if (command.includes('config --format json')) {
        return { code: 0, timedOut: false, tail: JSON.stringify({ services: { backend: {}, physics: {}, frontend: { depends_on: { backend: {} } } } }) };
      }
      if (command.includes(' ps ')) {
        return { code: 0, timedOut: false, tail: '[]' };
      }
      return { code: 0, timedOut: false, tail: '' };
    },
  };
  /** What the merges made Relay run in the project (its own looks at Docker Compose left out). */
  const ran = () => calls.filter((command) => !/ (ps|config|logs) /.test(command));

  setup(() => {
    tmp = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'relay-refresh-')));
    project = path.join(tmp, 'wan-editor');
    fs.mkdirSync(path.join(project, 'scripts', 'dev'), { recursive: true });
    fs.writeFileSync(path.join(project, 'scripts', 'dev', 'reload-daemons.sh'), '#!/bin/sh\n');
    fs.writeFileSync(path.join(project, 'docker-compose.yml'), 'services: {}\n');
    core = new StoreCore({ path: ':memory:' });
    calls = [];
    up = true;
    fails = new Set();
    timing = { settleMs: 40, answerMs: 5 };
    failTail = 'Not restarting: 1 generation job(s) still running. Wait for them to finish, then retry.';
    slow = new Map();
    said = [];
    events = [];
    leadAsked = [];
    read = [];
    state.clear();
    const log = { info: () => undefined, warn: () => undefined, error: () => undefined } as never;
    const kept = { get: <T>(key: string) => state.get(key) as T | undefined, set: (key: string, value: unknown) => void (value === undefined ? state.delete(key) : state.set(key, value)) };
    runs = new ProductRuns({ core, commands, log, worktrees: () => undefined, milestones: () => undefined as never, slices: () => undefined as never, backupsOf: () => path.join(tmp, 'backups'), portOwner: async () => (up ? { pid: '42', command: 'com.docker.backend' } : undefined), state: kept });
    refresh = new ProductRefresh({
      product: runs,
      commands,
      log,
      now: () => Date.now(),
      state: kept,
      said: (_project, id, text) => said.push({ id, text }),
      sliceEvent: (runId, refreshed) => events.push({ runId, ok: refreshed.ok, text: refreshed.text }),
      ask: async (_project, text) => (read.push(text), 'A generation job was still running, so the reload script refused to restart the daemons. Restarting once it finishes puts it right.'),
      askLead: async (_project, text) => void leadAsked.push(text),
      answers: async () => true,
      timing,
    });
  });

  teardown(async () => {
    await refresh.quiet();
    refresh.stop();
    await runs.quiet();
    core.close();
    fs.rmSync(tmp, { recursive: true, force: true });
  });

  test('a merge touching backend/scripts/*.py, with rules for that path, runs the command and restarts the named service, once each, in order; then one quiet line, on the Run page, in the Project chat and in the slice\'s events', async () => {
    recipe({ refresh: RULES });
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/blender_pose.py', 'frontend/src/App.tsx'] });
    await sleep(80);
    await refresh.quiet();
    assert.deepEqual(ran(), ['scripts/dev/reload-daemons.sh --rebuild', 'docker compose restart physics']);
    assert.equal(said.length, 1);
    assert.match(said[0].text, /^Refreshed after 03 merged: reloaded the Blender daemons, restarted physics · \d+ s$/);
    const view = runs.view(project);
    assert.equal(view.refresh?.state, 'done');
    assert.equal(view.refresh?.line, said[0].text);
    assert.deepEqual(events.map((event) => [event.runId, event.ok]), [['run-3', true]]);
    assert.match(events[0].text, /^reloaded the Blender daemons, restarted physics · \d+ s$/);
  });

  test('a merge touching only docs/ runs nothing and says nothing', async () => {
    recipe({ refresh: RULES });
    refresh.merged(project, { runId: 'run-4', label: '04', files: ['docs/notes.md'] });
    await sleep(80);
    await refresh.quiet();
    assert.deepEqual(ran(), []);
    assert.deepEqual(said, []);
    assert.equal(runs.view(project).refresh, undefined);
  });

  test('two merges in quick succession make one refresh, after the last, named for both', async () => {
    recipe({ refresh: RULES });
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/a.py'] });
    await sleep(10);
    refresh.merged(project, { runId: 'run-4', label: '04', files: ['physics/sim.py'] });
    await sleep(100);
    await refresh.quiet();
    assert.deepEqual(ran(), ['scripts/dev/reload-daemons.sh --rebuild', 'docker compose restart physics']);
    assert.equal(said.length, 1);
    assert.match(said[0].text, /^Refreshed after 03 and 04 merged: /);
    assert.deepEqual(events.map((event) => event.runId), ['run-3', 'run-4']);
  });

  test('a product that is not running is left alone', async () => {
    recipe({ refresh: RULES });
    up = false;
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/a.py'] });
    await sleep(80);
    await refresh.quiet();
    assert.deepEqual(ran(), []);
    assert.deepEqual(said, []);
    assert.deepEqual(leadAsked, []);
  });

  test('a refresh that fails is the Run page\'s failure box: what failed, its last lines, and what Lead found when it read it first; what came after it is not run', async () => {
    recipe({ refresh: RULES });
    fails.add('reload-daemons.sh');
    failTail = 'Not restarting: the backend at http://localhost:8000 is unreachable, so running jobs cannot be checked. Start it with docker compose up -d.';
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/a.py'] });
    await sleep(80);
    await refresh.quiet();
    assert.deepEqual(ran(), ['scripts/dev/reload-daemons.sh --rebuild'], 'stopped at the rule that failed');
    const failure = runs.view(project).refresh?.failure;
    assert.equal(runs.view(project).refresh?.state, 'failed');
    assert.equal(failure?.what, 'Refreshing it after 03 merged failed: `scripts/dev/reload-daemons.sh --rebuild` ended with exit code 1.');
    assert.match(failure?.lines ?? '', /is unreachable/);
    assert.equal(failure?.looking, false);
    assert.match(failure?.found ?? '', /^A generation job was still running/);
    assert.equal(read.length, 1, 'Lead read it, once');
    assert.match(read[0], /Do not change anything/);
    assert.deepEqual(events.map((event) => [event.ok, event.text]), [[false, '`scripts/dev/reload-daemons.sh --rebuild` ended with exit code 1.']]);
    assert.equal(said[0].text, failure?.what);
  });

  test('a refresh the product refuses as busy (its generation jobs still running) waits with one quiet line and is tried again, never the failure box; once the jobs are done it is refreshed', async () => {
    recipe({ refresh: RULES });
    fails.add('reload-daemons.sh');
    Object.assign(timing, { busyRetryMs: 60, busyForMs: 60_000 });
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/a.py'] });
    await sleep(250);
    const waiting = runs.view(project).refresh;
    assert.deepEqual([waiting?.state, waiting?.line, waiting?.failure], ['refreshing', REFRESH_WAITS_LINE, null]);
    assert.ok(ran().filter((command) => command.includes('reload-daemons.sh')).length >= 2, 'tried again');
    assert.deepEqual(said.map((one) => one.text), [REFRESH_WAITS_LINE], 'said once, however often it is tried');
    assert.deepEqual(read, [], 'nothing for Lead to read: it is not a failure');
    fails.clear();
    await sleep(150);
    await refresh.quiet();
    assert.equal(runs.view(project).refresh?.state, 'done');
    assert.match(said.at(-1)?.text ?? '', /^Refreshed after 03 merged: reloaded the Blender daemons, restarted physics/);
    assert.deepEqual(events.map((event) => [event.runId, event.ok]), [['run-3', true]], 'one event for the slice, once it is done');
  });

  test('a refresh still refused as busy after its hour of tries is the failure box', async () => {
    recipe({ refresh: RULES });
    fails.add('reload-daemons.sh');
    Object.assign(timing, { busyRetryMs: 30, busyForMs: 120 });
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/a.py'] });
    await sleep(400);
    await refresh.quiet();
    const view = runs.view(project).refresh;
    assert.equal(view?.state, 'failed');
    assert.equal(view?.failure?.what, 'Refreshing it after 03 merged failed: `scripts/dev/reload-daemons.sh --rebuild` ended with exit code 1, and it was still busy after an hour of trying again.');
    assert.deepEqual(said.map((one) => one.text), [REFRESH_WAITS_LINE, view?.failure?.what]);
  });

  test('refreshed now, when Lead asks (product_run refresh): every rule, or those for the paths given; a busy refusal said, never waited on; the Run page\'s record left alone', async () => {
    recipe({ refresh: RULES });
    assert.match((await refresh.now(project)).text, /^Refreshed: reloaded the Blender daemons, restarted physics · \d+ s$/);
    assert.deepEqual(ran(), ['scripts/dev/reload-daemons.sh --rebuild', 'docker compose restart physics']);
    calls = [];
    assert.match((await refresh.now(project, ['physics/sim.py'])).text, /^Refreshed: restarted physics · \d+ s$/);
    assert.deepEqual(ran(), ['docker compose restart physics'], 'only the rules for those paths');
    assert.deepEqual(await refresh.now(project, ['docs/x.md']), { ok: false, text: 'No refresh rule is for docs/x.md, so nothing was run.' });
    fails.add('reload-daemons.sh');
    const busy = await refresh.now(project);
    assert.equal(busy.ok, false);
    assert.match(busy.text, /^The product refused it as busy: `scripts\/dev\/reload-daemons\.sh --rebuild` ended with exit code 1\. Try again once its jobs are done\.\n\nNot restarting: 1 generation job/);
    assert.deepEqual(said, []);
    assert.equal(runs.view(project).refresh, undefined);
    up = false;
    assert.deepEqual(await refresh.now(project), { ok: false, text: 'The product is not running: there is nothing to refresh, and its next start runs the code as it is.' });
  });

  test('what counts as refused because busy: the reload script\'s words, or exit code 75; never a broken one', () => {
    assert.equal(refusedAsBusy({ code: 1, tail: 'Not restarting: 2 generation job(s) still running. Wait for them to finish, then retry.' }), true);
    assert.equal(refusedAsBusy({ code: BUSY_EXIT, tail: '' }), true);
    assert.equal(refusedAsBusy({ code: 1, tail: 'Not restarting: the backend at http://localhost:8000 is unreachable, so running jobs cannot be checked.' }), false);
    assert.equal(refusedAsBusy({ code: 1, tail: 'backend did not come back within 2 minutes' }), false);
    assert.equal(refusedAsBusy({ code: 1, timedOut: true, tail: 'still running, retry' }), false);
  });

  test('no rules at all: Lead is asked once to work them out (never the owner), and nothing is run; a dev server that reloads by itself needs nothing', async () => {
    recipe({});
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/a.py'] });
    await sleep(80);
    await refresh.quiet();
    refresh.merged(project, { runId: 'run-4', label: '04', files: ['backend/scripts/b.py'] });
    await sleep(80);
    await refresh.quiet();
    assert.deepEqual(leadAsked, [REFRESH_ASK], 'once');
    assert.match(REFRESH_ASK, /run_recipe_save/);
    assert.deepEqual(ran(), []);
    assert.deepEqual(said, []);
    // An empty list says nothing is needed: Lead is not asked
    state.clear();
    leadAsked = [];
    recipe({ refresh: [] });
    refresh.merged(project, { runId: 'run-5', label: '05', files: ['backend/scripts/c.py'] });
    await sleep(80);
    await refresh.quiet();
    assert.deepEqual(leadAsked, []);
    // vite, uvicorn --reload, nodemon reload by themselves; a Docker Compose product may not
    assert.equal(reloadsByItself('npm run dev', { dev: 'vite --port 5173' }), true);
    assert.equal(reloadsByItself('uvicorn app:app --reload'), true);
    assert.equal(reloadsByItself('npx nodemon server.js'), true);
    assert.equal(reloadsByItself('node server.js'), false);
    assert.equal(reloadsByItself('docker compose up -d'), false);
  });

  test('it never runs while the data is being backed up: it waits for the backup to end', async () => {
    recipe({ refresh: RULES, backup: 'make backup' });
    slow.set('make backup', 200);
    const backup = runs.backup(project, 'before a merge');
    await sleep(5);
    refresh.merged(project, { runId: 'run-3', label: '03', files: ['backend/scripts/a.py'] });
    await sleep(80);
    assert.deepEqual(ran(), ['make backup'], 'held while the backup runs');
    await backup;
    await sleep(80);
    await refresh.quiet();
    assert.deepEqual(ran(), ['make backup', 'scripts/dev/reload-daemons.sh --rebuild', 'docker compose restart physics']);
  });

  test('saving refuses a rule whose script is not in the project, or that restarts a service the product does not have', async () => {
    recipe({});
    const base: RunRecipe = { start: 'docker compose up -d', stop: 'docker compose down', url: 'http://localhost:5174' };
    assert.deepEqual(await runs.saveRecipe(project, { ...base, refresh: [{ when: 'backend/**', run: 'scripts/dev/missing.sh' }] }), { problem: 'The rule of "After a merge": it names scripts/dev/missing.sh, which is not in the project.', field: 'refresh' });
    assert.deepEqual(await runs.saveRecipe(project, { ...base, refresh: [RULES[0], { when: 'physics/**', restart: ['physic'] }] }), { problem: 'Rule 2 of "After a merge" restarts physic, which is not a service of the product (it has backend, physics, frontend).', field: 'refresh' });
    assert.deepEqual(await runs.saveRecipe(project, { ...base, refresh: [{ when: 'x', run: 'scripts/dev/reload-daemons.sh', restart: 'all' }] }), { problem: 'The rule of "After a merge" must do one thing: run a command, or restart services, or restart all.', field: 'refresh' });
    assert.deepEqual(await runs.saveRecipe(project, { start: 'npm start', stop: 'pkill node', refresh: [{ when: '*', restart: ['web'] }] }), { problem: 'The rule of "After a merge" restarts services, but the product is not run with Docker Compose: restart all instead.', field: 'refresh' });
    assert.deepEqual(await runs.saveRecipe(project, { ...base, refresh: RULES }), { problem: null });
    assert.deepEqual(runs.recipe(project).recipe?.refresh, RULES);
  });

  test('the rules, matched and written: globs, the "After a merge" field\'s one rule a line, a slice named by its number', () => {
    assert.equal(globMatches('backend/scripts/*.py', 'backend/scripts/pose.py'), true);
    assert.equal(globMatches('backend/scripts/*.py', 'backend/scripts/sub/pose.py'), false);
    assert.equal(globMatches('physics/**', 'physics/a/b.py'), true);
    assert.equal(globMatches('**/*.py', 'a.py'), true);
    assert.equal(globMatches('backend/scripts', 'backend/scripts/x.py'), true);
    assert.equal(globMatches('*', 'docs/x.md'), true);
    assert.deepEqual(rulesMatching(RULES, ['docs/x.md']), []);
    const text = refreshText([...RULES, { when: '*', restart: 'all' }]);
    assert.equal(text, 'backend/scripts/*.py: run scripts/dev/reload-daemons.sh --rebuild # reloaded the Blender daemons\nbackend/scripts/*.py, physics/**: restart physics\n*: restart all');
    assert.deepEqual(parseRefresh(text).rules, [...RULES, { when: '*', restart: 'all' }]);
    assert.deepEqual(parseRefresh('  \n'), { rules: undefined, problem: null });
    assert.equal(parseRefresh('reload the daemons please').problem, 'Line 1 is not a rule: write "paths: run a command", "paths: restart a service" or "paths: restart all".');
    assert.equal(sliceLabel('.relay/milestones/m5/03-pose-daemons.md', 'Pose daemons'), '03');
    assert.equal(sliceLabel(undefined, 'Pose daemons'), '"Pose daemons"');
  });
  test('at the engine\'s start, a refresh left under way is cut short with why, and a failure no one reads any more is not shown as being read', () => {
    runs.keepRefresh(project, { state: 'refreshing', after: '03', beganAt: 1, at: null, did: [], line: REFRESH_WAITS_LINE, failure: null });
    const other = path.join(tmp, 'other');
    runs.keepRefresh(other, { state: 'failed', after: '04', beganAt: 1, at: 2, did: [], line: 'failed', failure: { what: 'failed', lines: '', found: null, looking: true } });
    runs.recover([project, other]);
    const cut = runs.lastRefresh(project);
    assert.deepStrictEqual([cut?.state, typeof cut?.at, cut?.line, cut?.failure?.looking], ['failed', 'number', REFRESH_CUT_SHORT, false]);
    assert.strictEqual(runs.lastRefresh(other)?.failure?.looking, false);
    assert.strictEqual(runs.lastRefresh(other)?.state, 'failed');
  });

  test('at the engine\'s start, a failed start whose output was being read is no longer "Reading what it printed…"', () => {
    const start = { beganAt: 1, steps: [], lastGoodMs: null, tookMs: null, failure: { kind: 'exit', what: 'it failed', at: 2, step: null, service: null, waiting: [], lines: '', found: null, looking: true, holder: null }, note: null };
    core.run("INSERT INTO product_runs (project, target, folder, state, url, reason, log, copied, started_at, began_at, start_json) VALUES (?, 'main', ?, 'failed', NULL, 'it failed', '', 0, 1, 1, ?)", project, project, JSON.stringify(start));
    runs.recover([]);
    const row = core.get<{ json: string }>('SELECT start_json AS json FROM product_runs WHERE project = ?', project);
    assert.strictEqual((JSON.parse(row?.json ?? '{}') as { failure: { looking: boolean } }).failure.looking, false);
  });
});
