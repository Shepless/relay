// test-seconds: 10
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { CommandResult, CommandRunner } from '../commands/CommandRunner';
import { NodeGitRunner } from '../git/Git';
import { useRecordsRoot } from '../records';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { heldToBuild, readySaid } from '../../shared/core';
import { ShellCommandRunner } from '../commands/CommandRunner';
import type { ProcessRegistry } from '../processes/ProcessRegistry';
import { NodeProcessSpawner } from '../processes/ProcessSpawner';
import { composeDownCommand, composeNameOf } from './compose';
import { portsFor, recipeFoundIn, recipeFromManifests, recipeInputs } from './recipe';

async function waitFor(what: string, check: () => boolean, ms = 20000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });

/** One command Relay ran, with what the folder it ran in held at that moment. */
interface Ran {
  command: string;
  cwd: string;
  env: Record<string, string>;
  /** The copy's `.env`, when it has one. */
  envFile: string | null;
  /** Whether the copy had the project's data. */
  data: string | null;
  /** Whether `node_modules` in the copy is a link to the project's. */
  linked: boolean;
}

/**
 * The baseline (docs/plans/relay-core.md, rule 4; stage 2): a project is proven buildable before anything builds.
 * Real repositories; the project's commands are answered by the test (`answer`), except where a test runs them for real.
 */
suite('The new core: the baseline', function () {
  this.timeout(90000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let records: string;
  let ran: Ran[];
  /** What each command of the project does, decided by the test: by default everything passes. */
  let answer: (ran: Ran) => Partial<CommandResult>;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const write = (file: string, text: string, root = repo) => {
    fs.mkdirSync(path.dirname(path.join(root, file)), { recursive: true });
    fs.writeFileSync(path.join(root, file), text);
  };
  /** How many baseline records the store holds. */
  const records1 = () => (runtime as unknown as { core: { all(sql: string): unknown[] } }).core.all('SELECT project FROM baselines').length;
  const commit = (message: string) => (git('add', '-A'), git('commit', '-q', '-m', message));
  const scripted: CommandRunner = {
    run: async (input) => {
      const at = (file: string) => {
        try {
          return fs.readFileSync(path.join(input.cwd, file), 'utf8');
        } catch {
          return null;
        }
      };
      let linked = false;
      try {
        linked = fs.lstatSync(path.join(input.cwd, 'node_modules')).isSymbolicLink();
      } catch {
        // (no node_modules in the copy)
      }
      const one: Ran = { command: input.command, cwd: input.cwd, env: input.env ?? {}, envFile: at('.env'), data: at('data/app.db'), linked };
      ran.push(one);
      return { code: 0, timedOut: false, tail: '', ...answer(one) };
    },
  };
  /** What the agent Relay asks aside replies, when a test has one: asked in a chat of Relay's own (stood in for here, as in the review loop's tests). */
  let agentSays: ((folder: string, text: string) => string) | undefined;
  /** The engine with the new core on for the project; resolves when its baseline has run. */
  const startOn = async () => {
    world.commands = scripted;
    runtime = await world.start();
    (runtime as unknown as { askAside: (deps: unknown, folder: string, text: string) => Promise<string | undefined> }).askAside = async (_deps, folder, text) => agentSays?.(folder, text);
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    return runtime.newCore.baselineOf(repo);
  };
  /** A project as wan-editor is: a package with a lockfile, installed packages, an env file with a port, data, and a product address. */
  const nodeProject = () => {
    write('.gitignore', 'node_modules/\n.env\ndata/\n');
    write('package.json', JSON.stringify({ name: 'scratch', scripts: { test: 'node --test' }, devDependencies: { left: '1.0.0' } }));
    write('package-lock.json', JSON.stringify({ name: 'scratch', lockfileVersion: 3 }));
    write('a.txt', 'original\n');
    commit('a node project');
    write('node_modules/left/index.js', 'module.exports = 1;\n');
    write('.env', 'API_KEY=secret\nPORT=3000\n');
    write('data/app.db', 'the owner\'s data\n');
    write('run.json', JSON.stringify({ start: 'npm start', stop: 'npm stop', url: 'http://localhost:5173', content: ['data/app.db'] }), records);
  };

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    ran = [];
    answer = () => ({});
    agentSays = undefined;
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    records = path.join(fs.realpathSync(world.dir), 'records');
    fs.mkdirSync(records);
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
  });
  teardown(async () => {
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('the recipe is found from the project\'s own files: its lockfile\'s install, its test script, what a copy is given, its ports and its data', async () => {
    nodeProject();
    assert.deepEqual(await recipeFromManifests(new NodeGitRunner(), repo), {
      install: ['npm ci'],
      test: 'npm test',
      link: [],
      copy: ['.env'],
      ports: [
        { name: 'RELAY_PRODUCT_PORT', port: 5173 },
        { name: 'PORT', port: 3000 },
      ],
      data: ['data/app.db'],
      source: 'manifests',
    });
  });

  test('a part of the project with its own package is installed in its own folder; a Python environment is lent by a link; a setup command already kept comes first', async () => {
    write('.gitignore', 'node_modules/\n.venv/\n');
    write('package.json', JSON.stringify({ name: 'top', scripts: { test: 'node --test' } }));
    write('web/package.json', JSON.stringify({ name: 'web', dependencies: { react: '18.0.0' } }));
    write('web/pnpm-lock.yaml', 'lockfileVersion: 9\n');
    write('api/package.json', JSON.stringify({ name: 'api', dependencies: { express: '4.0.0' } }));
    write('api/yarn.lock', '# yarn\n');
    commit('parts');
    write('.venv/bin/python', '#!/bin/sh\n');
    write('web/node_modules/react/index.js', '');
    write('worktrees.json', JSON.stringify({ link: ['web/node_modules'], copy: [], setup: 'make tools' }), records);
    const recipe = await recipeFromManifests(new NodeGitRunner(), repo);
    assert.deepEqual(recipe.install, ['make tools', 'yarn --cwd api install --frozen-lockfile', 'pnpm --dir web install --frozen-lockfile']);
    assert.deepEqual(recipe.link, ['.venv'], 'never the packages of a part it installs, even where the records asked for the link');
    assert.equal(recipe.test, 'npm test');
  });

  test('a project whose tests are behind its Makefile is tested with `make test`, never taken for one with no tests; the rules still have the last word', async () => {
    // (tiktok, 2026-11-29: packages in a part, no test script at its top, `make test` running both suites in containers)
    write('frontend/package.json', JSON.stringify({ name: 'frontend', dependencies: { vue: '3.5.32' }, scripts: { test: 'vitest' } }));
    write('frontend/package-lock.json', '{}');
    write('Makefile', 'TEST_COMPOSE = docker compose -f docker-compose.test.yml\n\n.PHONY: test test-backend\n\ntest-backend:\n\t$(TEST_COMPOSE) run --rm backend-tests\n\ntest: test-backend\n');
    const recipe = await recipeFromManifests(new NodeGitRunner(), repo);
    assert.equal(recipe.test, 'make test');
    assert.deepEqual(recipe.install, ['npm --prefix frontend ci']);
    // A Makefile with no `test` target names no tests (a variable or another target that only starts with the word is not one)
    write('Makefile', 'tests := a b\ntest-backend:\n\ttrue\ntest:=x\n');
    assert.equal((await recipeFromManifests(new NodeGitRunner(), repo)).test, null);
    // The owner's own word in the rules wins, either way
    write('Makefile', 'test:\n\ttrue\n');
    write('rules.md', 'check-command: none\n', records);
    assert.equal((await recipeFromManifests(new NodeGitRunner(), repo)).test, null);
    write('rules.md', 'check-command: make test-backend\n', records);
    assert.equal((await recipeFromManifests(new NodeGitRunner(), repo)).test, 'make test-backend');
  });

  test('the command a project is tested with is one fact: what the baseline proved on the new core (`make test`, which nothing else finds), and what is found in its files otherwise; turned on again with that check passed, it is not run a second time', async () => {
    write('frontend/package.json', JSON.stringify({ name: 'frontend', dependencies: { vue: '3.5.32' }, scripts: { test: 'vitest' } }));
    write('frontend/package-lock.json', '{}');
    write('Makefile', '.PHONY: test\n\ntest:\n\ttrue\n');
    commit('tests behind make');
    world.commands = scripted;
    runtime = await world.start();
    // The new core off: as found before (nothing here names a test command)
    assert.equal(runtime.testCommandOf(repo), undefined);
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.recipe?.test, 'make test');
    assert.equal(runtime.testCommandOf(repo), 'make test');
    // Turned on again with that check passed and nothing changed since: it is not run a second time
    const runs = () => world.logged.filter((line) => line.event === 'baseline.started').length;
    const before = runs();
    await runtime.newCore.set(repo, false);
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    assert.equal(runs(), before);
  });

  test('turning the new core on runs the baseline: a fresh copy of main, installed, tested once, and saved as the project\'s one record', async () => {
    nodeProject();
    const baseline = await startOn();
    assert.equal(baseline?.state, 'passed');
    assert.equal(baseline?.running, false);
    assert.deepEqual(baseline?.missing, []);
    assert.equal(baseline?.recipe?.test, 'npm test');
    assert.deepEqual(baseline?.recipe?.install, ['npm ci']);
    assert.equal(baseline?.commit, git('rev-parse', '--short=7', 'HEAD'));
    assert.equal(typeof baseline?.at, 'number');
    assert.equal(typeof baseline?.tookMs, 'number');
    // What Relay ran, itself, in a copy of its own
    assert.deepEqual(ran.map((one) => one.command), ['npm ci', 'npm test']);
    for (const one of ran) {
      assert.match(one.cwd, /worktrees.*\/baseline$/);
      assert.notEqual(one.cwd, repo);
      assert.equal(one.env.RELAY_PROJECT, repo);
      assert.equal(one.linked, false, 'the copy is not lent the project folder\'s packages');
      // The copy has its own ports, in its settings and in what its commands are given, and a copy of the data
      assert.notEqual(one.env.PORT, '3000');
      assert.equal(Number(one.env.PORT), Number(one.env.RELAY_PORT_BASE) + 1);
      assert.equal(one.env.RELAY_PRODUCT_PORT, one.env.RELAY_PORT_BASE);
      assert.equal(one.envFile, `API_KEY=secret\nPORT=${one.env.PORT}\n`);
      assert.equal(one.data, 'the owner\'s data\n');
    }
    assert.equal(fs.existsSync(ran[0].cwd), false, 'the baseline\'s copy is gone');
    assert.equal(fs.readFileSync(path.join(repo, '.env'), 'utf8'), 'API_KEY=secret\nPORT=3000\n', 'the project\'s own settings are untouched');
    assert.equal(git('status', '--porcelain'), '');
    assert.equal(records1(), 1);
    // Builds may start, and the tests Relay runs from now on are the recipe's
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md'), undefined);
    assert.equal(runtime.newCore.testCommand(repo), 'npm test');
    assert.equal(runtime.newCore.view(repo)?.need, null);
  });

  test('a broken recipe is caught at set-up: no slice starts, and the plan says why once, in plain words, with what is missing', async () => {
    nodeProject();
    answer = (one) => (one.command === 'npm ci' ? { code: 1, tail: 'npm ERR! code E404\nnpm ERR! left@1.0.0 is not in the registry\n' } : {});
    const baseline = await startOn();
    assert.equal(baseline?.state, 'failed');
    assert.deepEqual(baseline?.missing, ['It could not be installed in a fresh copy: `npm ci` ended with exit code 1.']);
    assert.match(baseline?.tail ?? '', /left@1\.0\.0 is not in the registry/);
    assert.equal(ran.some((one) => one.command === 'npm test'), false, 'the tests are not run on a copy that did not install');
    const said = 'Nothing is built in this project until it can be installed and tested in a fresh copy of it. It could not be installed in a fresh copy: `npm ci` ended with exit code 1.';
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md'), said);
    // The engine refuses the build itself, however it is asked for
    const started = await runtime.slices.start({ specPath: '.relay/milestones/m1/01-a.md', cwd: repo, agentName: 'Lead' });
    assert.deepEqual(started, { ok: false, reason: 'conflict', detail: said });
    assert.equal(runtime.orchestration.listRuns().length, 0, 'nothing was started');
    // The project-level need, for the Project page's note
    assert.deepEqual(runtime.newCore.view(repo)?.need, {
      kind: 'set-up',
      text: 'Nothing is built in this project until it can be installed and tested in a fresh copy of it.',
      missing: ['It could not be installed in a fresh copy: `npm ci` ended with exit code 1.'],
      output: 'npm ERR! code E404\nnpm ERR! left@1.0.0 is not in the registry\n',
      working: false,
    });
    // The slice made to put it right is let through
    runtime.newCore.exempt(repo, '.relay/milestones/side/01-fix.md');
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/side/01-fix.md'), undefined);
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md'), said);
  });

  test('tests that do not pass on the project as it is are a failed baseline too, said as that', async () => {
    nodeProject();
    answer = (one) => (one.command === 'npm test' ? { code: 1, tail: '3 passing\n1 failing\n' } : {});
    const baseline = await startOn();
    assert.equal(baseline?.state, 'failed');
    assert.deepEqual(baseline?.missing, ['Its tests do not pass in a fresh copy: `npm test` ended with exit code 1 on the project as it is, before any slice.']);
  });

  test('when the project\'s own files do not give a recipe that passes, an agent works one out in the copy, and Relay runs it itself to confirm', async () => {
    nodeProject();
    const asked: { folder: string; text: string }[] = [];
    agentSays = (folder, text) => (asked.push({ folder, text }), 'I read the README.\n\ninstall: npm ci --ignore-scripts\ntest: `sh scripts/test.sh`\nlink: none');
    answer = (one) => (one.command === 'npm test' ? { code: 127, tail: 'sh: node: command not found\n' } : {});
    const baseline = await startOn();
    assert.equal(baseline?.state, 'passed', JSON.stringify(baseline));
    assert.equal(baseline?.recipe?.source, 'agent');
    assert.deepEqual(baseline?.recipe?.install, ['npm ci --ignore-scripts']);
    assert.equal(baseline?.recipe?.test, 'sh scripts/test.sh');
    assert.deepEqual(ran.map((one) => one.command), ['npm ci', 'npm test', 'npm ci --ignore-scripts', 'sh scripts/test.sh'], 'the agent\'s commands were run by Relay, in a fresh copy');
    assert.equal(runtime.newCore.testCommand(repo), 'sh scripts/test.sh');
    // (asked once, in the copy the failed try left, with what failed)
    assert.equal(asked.length, 1);
    assert.match(asked[0].folder, /worktrees.*\/baseline$/);
    assert.match(asked[0].text, /`npm test` ended like this:\n```\nsh: node: command not found\n```/);
    // Run again later, what the agent worked out is tried first
    ran = [];
    await runtime.newCore.runBaseline(repo);
    assert.deepEqual(ran.map((one) => one.command), ['npm ci --ignore-scripts', 'sh scripts/test.sh']);
  });

  test('an agent\'s word is never the proof: commands it reports that do not pass leave the baseline failed', async () => {
    nodeProject();
    agentSays = () => 'install: none\ntest: make test\nlink: none\n\nI ran it and it passes.';
    answer = (one) => (one.command === 'npm ci' ? {} : { code: 2, tail: 'make: *** No rule to make target `test\'.  Stop.\n' });
    const baseline = await startOn();
    assert.equal(baseline?.state, 'failed');
    assert.deepEqual(baseline?.missing, ['Its tests do not pass in a fresh copy: `make test` ended with exit code 2 on the project as it is, before any slice.']);
    assert.deepEqual(ran.map((one) => one.command), ['npm ci', 'npm test', 'make test']);
  });

  test('a project whose own files name a test command is not made "a project with no tests" on an agent\'s word', async () => {
    nodeProject();
    agentSays = () => 'install: none\ntest: none';
    answer = (one) => (one.command === 'npm test' ? { code: 1, tail: '1 failing\n' } : {});
    const baseline = await startOn();
    assert.equal(baseline?.state, 'failed');
    assert.deepEqual(ran.map((one) => one.command), ['npm ci', 'npm test']);
  });

  test('a project with no tests at all passes a baseline of "installs and has no tests": it is built, and told so', async () => {
    write('a.txt', 'original\n');
    write('notes.md', '# Notes\n');
    commit('no manifests, no tests');
    const baseline = await startOn();
    assert.equal(baseline?.state, 'no_tests');
    assert.equal(baseline?.recipe?.test, null);
    assert.deepEqual(ran, [], 'nothing to install, nothing to run');
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md'), undefined);
    assert.equal(runtime.newCore.testCommand(repo), 'none');
    assert.equal(runtime.newCore.view(repo)?.need, null);
    assert.equal(runtime.newCore.view(repo)?.baseline?.state, 'no_tests');
  });

  test('the baseline is run again when what its recipe is worked out from changes (a lockfile, the rules), and at most once a day otherwise', async () => {
    nodeProject();
    await startOn();
    assert.equal(ran.length, 2);
    assert.equal(runtime.newCore.due(repo), false);
    assert.equal(await runtime.newCore.baselineIfDue(repo), undefined);
    write('a.txt', 'a change that is not the recipe\'s\n');
    commit('code');
    assert.equal(runtime.newCore.due(repo), false);
    assert.equal(ran.length, 2, 'not run again');
    // A lockfile
    const before = recipeInputs(repo);
    write('package-lock.json', JSON.stringify({ name: 'scratch', lockfileVersion: 3, packages: { 'node_modules/right': { version: '2.0.0' } } }));
    commit('a dependency');
    assert.notEqual(recipeInputs(repo), before);
    assert.equal(runtime.newCore.due(repo), true);
    assert.equal((await runtime.newCore.baselineIfDue(repo))?.state, 'passed');
    assert.equal(ran.length, 4);
    assert.equal(runtime.newCore.due(repo), false);
    // The recipe itself: the test command named in the project's rules
    write('rules.md', '# Rules\n\ncheck-command: npm run test:fast\n', records);
    assert.equal(runtime.newCore.due(repo), true);
    assert.equal((await runtime.newCore.baselineIfDue(repo))?.recipe?.test, 'npm run test:fast');
    assert.deepEqual(ran.slice(4).map((one) => one.command), ['npm ci', 'npm run test:fast']);
    // A day later
    world.time += 24 * 60 * 60_000 + 1;
    assert.equal(runtime.newCore.due(repo), true);
    await runtime.newCore.baselineIfDue(repo);
    assert.equal(ran.length, 8);
    assert.equal(records1(), 1, 'still one record');
  });

  test('a test command edited in the rules is used at once: builds are held while the baseline proves it, not an hour later', async () => {
    nodeProject();
    await startOn();
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md'), undefined);
    write('rules.md', '# Rules\n\ncheck-command: npm run test:fast\n', records);
    assert.match(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md') ?? '', /checking this project again with the test command now named in its rules/);
    await runtime.newCore.runBaseline(repo);
    assert.equal(runtime.newCore.testCommand(repo), 'npm run test:fast');
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md'), undefined);
    // A command that fails: held by the failed baseline, never started over and over
    answer = (one) => (one.command === 'npm run test:broken' ? { code: 1, tail: '1 failing\n' } : {});
    agentSays = () => 'install: none\ntest: none';
    write('rules.md', '# Rules\n\ncheck-command: npm run test:broken\n', records);
    runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md');
    await runtime.newCore.runBaseline(repo);
    const runs = ran.length;
    assert.match(runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md') ?? '', /Nothing is built in this project/);
    runtime.newCore.holds(repo, '.relay/milestones/m1/01-a.md');
    await new Promise((resolve) => setTimeout(resolve, 50));
    assert.equal(ran.length, runs, 'not run again');
  });

  test('a re-run that fails stops new builds and says so; it fails nothing that is already being built', async () => {
    nodeProject();
    world.agents.Coder.onDispatch = [{ wait: 200 }, { write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    await startOn();
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const { loopId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string };
    // While it is built, the lockfile changes and the project no longer installs in a fresh copy
    write('package-lock.json', JSON.stringify({ name: 'scratch', lockfileVersion: 3, broken: true }));
    commit('a lockfile that does not install');
    let broken = true;
    answer = (one) => (broken && one.command === 'npm ci' && /\/baseline$/.test(one.cwd) ? { code: 1, tail: 'npm ERR! the lockfile is broken\n' } : {});
    assert.equal((await runtime.newCore.baselineIfDue(repo))?.state, 'failed');
    broken = false;
    assert.match(runtime.newCore.holds(repo, '.relay/milestones/m1/02-b.md') ?? '', /^Nothing is built in this project until/);
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    assert.equal(runtime.orchestration.getLoop(loopId)?.state, 'approved', 'the slice in flight was not failed by it');
    assert.equal(runtime.newCore.view(repo)?.need?.kind, 'set-up');
    // Put right, it passes again and builds start
    assert.equal((await runtime.newCore.runBaseline(repo)).state, 'passed');
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/02-b.md'), undefined);
  });

  test('a failed baseline is run again once main moves past the commit it failed on (a fix made outside Relay), and not before', async () => {
    nodeProject();
    await startOn();
    let broken = true;
    answer = (one) => (broken && one.command === 'npm test' && /\/baseline$/.test(one.cwd) ? { code: 1, tail: 'a test fails\n' } : {});
    assert.equal((await runtime.newCore.runBaseline(repo)).state, 'failed');
    const runs = ran.length;
    assert.equal(await runtime.newCore.baselineIfDue(repo), undefined, 'main has not moved: nothing new to learn');
    assert.equal(ran.length, runs);
    broken = false;
    write('a.txt', 'the fix, committed in a terminal\n');
    commit('fix the test');
    assert.equal((await runtime.newCore.baselineIfDue(repo))?.state, 'passed');
    assert.equal(runtime.newCore.holds(repo, '.relay/milestones/m1/02-b.md'), undefined);
  });

  test('a baseline cut short by Relay quitting says nothing of the project: its record is kept as it was, and it is run again at the next start', async () => {
    nodeProject();
    await startOn();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
    // (the next run's install is under way when Relay quits: its command is cut off, as a quit cuts it)
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    let reached: () => void = () => undefined;
    const under = new Promise<void>((resolve) => (reached = resolve));
    const real = scripted.run;
    world.commands = { run: async (input) => (reached(), await held, { ...(await real(input)), code: null, tail: '' }) };
    await runtime.shutdown();
    runtime = await world.start();
    const run = runtime.newCore.runBaseline(repo);
    await under;
    runtime.newCore.stop();
    release();
    await run;
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed', 'not made a failure by the quit');
    await runtime.shutdown();
    world.commands = scripted;
    ran = [];
    runtime = await world.start();
    await runtime.newCore.settled();
    assert.deepEqual(ran.map((one) => one.command), ['npm ci', 'npm test'], 'run again at the start, by itself');
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
    assert.equal(runtime.newCore.due(repo), false);
  });

  test('a build\'s copy is made self-contained from the recipe: its own install, its own ports, its settings and a copy of the data', async () => {
    nodeProject();
    await startOn();
    ran = [];
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const { loopId, runId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string };
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    assert.equal(runtime.orchestration.getLoop(loopId)?.state, 'approved');
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string)?.path as string;
    assert.deepEqual(ran.map((one) => [one.command, one.cwd]), [['npm ci', copy], ['npm test', copy]]);
    assert.equal(ran[1].envFile, `API_KEY=secret\nPORT=${ran[1].env.PORT}\n`);
    assert.equal(ran[1].data, 'the owner\'s data\n');
    assert.equal(ran[1].linked, false);
    // Merged after main moved: the merge copy is its own too, with other ports than the build's
    write('other.txt', 'moved\n');
    commit('main moved');
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'added', JSON.stringify(landed));
    const merge = ran.filter((one) => /\/merge$/.test(one.cwd));
    assert.deepEqual(merge.map((one) => one.command), ['npm ci', 'npm test']);
    assert.notEqual(merge[1].env.PORT, ran[1].env.PORT);
    // What a copy was given (its settings, its data) is never part of the slice's work
    assert.deepEqual(landed.files, ['a.txt']);
    assert.equal(git('status', '--porcelain'), '');
  });

  test('while the first baseline runs, the project and a waiting slice say what Relay is doing and for how long: installing, then running its tests', async () => {
    nodeProject();
    const said: { step: string | undefined; ready: string | undefined; waits: string }[] = [];
    // (looked at as each of the project's commands is run: the install, then the tests; two minutes into the run)
    answer = () => {
      const view = runtime.newCore.view(repo);
      const now = (view?.baseline?.doing?.since ?? 0) + 130_000;
      said.push({ step: view?.baseline?.doing?.step, ready: readySaid(view, now)?.text, waits: heldToBuild(view, now) });
      return {};
    };
    const baseline = await startOn();
    assert.deepEqual(said, [
      { step: 'install', ready: 'Checking it can be built… installing what it needs, 2 min so far', waits: 'waiting: checking the project can be built: installing what it needs, 2 min so far' },
      { step: 'test', ready: 'Checking it can be built… running its tests, 2 min so far', waits: 'waiting: checking the project can be built: running its tests, 2 min so far' },
    ]);
    // Once it has run nothing is said to be under way
    assert.equal(baseline?.doing, undefined);
    assert.match(readySaid(runtime.newCore.view(repo), Date.now())?.text ?? '', /^Ready to build · /);
  });

  test('a project whose compose file names its Docker Compose project (tiktok\'s is `tiktok-dev`): every command Relay runs in a copy is given a Compose name that is the copy\'s alone, and the copy\'s containers are taken down with it; nothing is ever said to Docker about the project\'s own', async () => {
    nodeProject();
    write('docker-compose.yml', 'name: scratch-dev\nservices:\n  db:\n    image: postgres:16\n');
    commit('its containers');
    await startOn();
    const inBaseline = ran.filter((one) => /\/baseline$/.test(one.cwd));
    assert.deepEqual(inBaseline.map((one) => one.command), ['npm ci', 'npm test']);
    const name = inBaseline[0].env.COMPOSE_PROJECT_NAME;
    assert.match(name, /^relay-baseline-[0-9a-f]{10}$/);
    assert.equal(inBaseline[1].env.COMPOSE_PROJECT_NAME, name);
    assert.equal(name, composeNameOf(inBaseline[0].cwd));
    // The baseline's copy is removed when it has run: what its tests may have left running under its name goes first
    const downs = ran.filter((one) => /docker compose/.test(one.command));
    assert.equal(downs[0].command, composeDownCommand(name, inBaseline[0].cwd));
    assert.match(downs[0].command, new RegExp(`grep -x '${name}'`));
    // (and the spare copy's, made after it and removed: every one is a copy's own name, asked outside the project)
    assert.ok(downs.every((one) => /grep -x 'relay-(baseline|spare)-[0-9a-f]{10}'/.test(one.command) && /down -v/.test(one.command) && one.cwd !== repo), downs.map((one) => one.command).join('\n'));
    // A build's copy has another name; what is run in the project folder itself has none
    ran = [];
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const { loopId, runId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string };
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    const copy = runtime.worktrees?.get(runtime.orchestration.getRun(runId)?.worktreeId as string)?.path as string;
    const built = ran.find((one) => one.cwd === copy && one.command === 'npm test');
    assert.equal(built?.env.COMPOSE_PROJECT_NAME, composeNameOf(copy));
    assert.notEqual(built?.env.COMPOSE_PROJECT_NAME, name);
    assert.deepEqual(runtime.newCore.agentEnv(copy), { COMPOSE_PROJECT_NAME: composeNameOf(copy) }, 'an agent started in the copy is given the same');
    assert.deepEqual(runtime.newCore.agentEnv(repo), {}, 'and one in the project folder nothing');
    assert.deepEqual(await runtime.newCore.envFor(repo, repo), { RELAY_PROJECT: repo });
    assert.equal(ran.some((one) => /scratch-dev/.test(one.command) || one.env.COMPOSE_PROJECT_NAME === 'scratch-dev'), false);
    // Merged, its copy removed: its containers are taken down too
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'added', JSON.stringify(landed));
    await waitFor('the copy\'s containers to be taken down', () => ran.some((one) => one.command === composeDownCommand(composeNameOf(copy), copy)));
    // (and the merge copy's, where the tests ran on the merged result: it is kept for the next merge, its containers are not)
    const mergeCopy = path.join(path.dirname(copy), 'merge');
    assert.ok(ran.some((one) => one.command === composeDownCommand(composeNameOf(mergeCopy), mergeCopy)), ran.filter((one) => /docker/.test(one.command)).map((one) => one.command.slice(0, 160)).join('\n'));
  });

  test('a project the new core is off for, as one is until it is switched: a backup that cannot be taken never fails a merge either (the one rule): not running, merged and said; running, three goes and then merged and said', async () => {
    nodeProject();
    write('run.json', JSON.stringify({ start: 'make dev', stop: 'make stop', url: 'http://localhost:5199', backup: 'make backup' }), records);
    answer = (one) => (one.command === 'make backup' ? { code: 1, tail: 'service "db" is not running' } : {});
    world.commands = scripted;
    runtime = await world.start();
    assert.equal(runtime.newCore.on(repo), false);
    const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const build = async (title: string) => {
      const { loopId, runId } = value(runtime.reviewLoop.start(lead.id, { title, spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string };
      await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
      return runId;
    };
    const backups = () => ran.filter((one) => one.command === 'make backup').length;
    const said = () => runtime.git.list(repo).filter((action) => action.kind === 'no_backup').map((action) => action.text);
    // The product is not running: there is no live data to protect
    const one = await runtime.land(await build('Add the parser'));
    assert.equal(one.state, 'added', JSON.stringify(one));
    assert.equal(backups(), 1);
    assert.deepEqual(said(), ['"Add the parser": no backup of your data was taken: the product was not running']);
    // It runs (something answers at its address) and the backup fails all the same: three goes, then merged, said loudly
    // (a failure of the backup itself: one of a service that is down has no live data to protect, and merges at once)
    world.ports[5199] = { pid: '4242', command: 'node server.js' };
    answer = (one) => (one.command === 'make backup' ? { code: 1, tail: 'pg_dump: error: out of disk' } : {});
    const two = await runtime.land(await build('Add the printer'));
    assert.equal(two.state, 'added', JSON.stringify(two));
    assert.equal(backups(), 4);
    assert.match(said().find((text) => /printer/.test(text)) ?? '', /^"Add the printer": NO BACKUP OF YOUR DATA WAS TAKEN BEFORE THIS MERGE\. Relay tried 3 times and each failed\./);
    assert.equal(world.events('question.asked').length, 0);
  });

  test('a command Relay ends because it ran too long takes its whole group with it, and the containers it started under the copy\'s Compose name', async () => {
    // (a `docker` of the test's own, first on the path, that writes down what it is asked. It has the copy's project
    // under Relay's name for it; one its own tests named themselves, started from the copy's folder (tiktok's `make
    // test`: `docker compose -p tiktok-tests-<sum>`); and the owner's, started from the project folder)
    const bin = path.join(world.dir, 'bin');
    const asked = path.join(world.dir, 'docker-asked');
    const name = composeNameOf('/relay/copies/slice-a');
    const containers = [`${name}|${world.dir}`, `scratch-tests-1a2b|${world.dir}`, `scratch-tests-1a2b|${world.dir}`, `scratch-parts|${path.join(world.dir, 'backend')}`, `scratch-dev|/owner/project`, `other-tests|${world.dir}-2`, '|'];
    write('docker', `#!/bin/sh\necho "$@" >> "${asked}"\n[ "$1 $2" = "compose ls" ] && echo "${name}" && echo scratch-dev\n[ "$1" = "ps" ] && printf '%s\\n' ${containers.map((one) => `'${one}'`).join(' ')}\nexit 0\n`, bin);
    fs.chmodSync(path.join(bin, 'docker'), 0o755);
    const was = process.env.PATH;
    process.env.PATH = `${bin}${path.delimiter}${was}`;
    try {
      const runner = new ShellCommandRunner(new NodeProcessSpawner(), { track: () => undefined } as unknown as ProcessRegistry, 'none');
      const child = path.join(world.dir, 'child-alive');
      const result = await runner.run({ cwd: world.dir, command: `(while true; do date > "${child}"; sleep 0.05; done) & sleep 30`, timeoutMs: 200, env: { COMPOSE_PROJECT_NAME: name } });
      assert.deepEqual([result.code, result.timedOut], [null, true]);
      // Taken down: Relay's name for the copy, and every project started from inside the copy's folder, once each.
      // Never the owner's (`scratch-dev`, started from the project folder), nor a folder's whose name only begins the same
      const said = fs.readFileSync(asked, 'utf8').trim().split('\n');
      assert.deepEqual(said.filter((line) => / down /.test(line)).sort(), [name, 'scratch-parts', 'scratch-tests-1a2b'].sort().map((one) => `compose -p ${one} down -v --remove-orphans --timeout 5`));
      assert.equal(said.some((line) => /scratch-dev|other-tests/.test(line)), false);
      // (what it started in the background went with it)
      fs.rmSync(child, { force: true });
      await new Promise((resolve) => setTimeout(resolve, 150));
      assert.equal(fs.existsSync(child), false);
      // A name that is not a copy's is never given to Docker
      assert.equal(composeDownCommand('tiktok-dev'), 'true');
      assert.doesNotMatch(composeDownCommand('tiktok-dev', world.dir), /tiktok-dev/);
    } finally {
      process.env.PATH = was;
    }
  });

  test('two copies of one project never share a port', async () => {
    const recipe = { ports: [{ name: 'PORT', port: 3000 }, { name: 'API_PORT', port: 8080 }] };
    const one = await portsFor('/relay/copies/slice-a', recipe);
    const two = await portsFor('/relay/copies/slice-b', recipe);
    assert.deepEqual(await portsFor('/relay/copies/slice-a', recipe), one, 'the same every time it is asked');
    assert.equal(Number(one.API_PORT), Number(one.PORT) + 1);
    assert.equal(Math.abs(Number(one.RELAY_PORT_BASE) - Number(two.RELAY_PORT_BASE)) >= 20, true);
    assert.deepEqual(await portsFor('/relay/copies/slice-a', { ports: [] }), {});
  });

  test('an agent\'s reply is read for the commands only, and names nothing when it found nothing', () => {
    const from = { install: ['npm ci'], test: 'npm test', link: ['.venv'], copy: ['.env'], ports: [], data: [], source: 'manifests' as const };
    assert.deepEqual(recipeFoundIn('Here you go.\n\ninstall: `make deps`\ninstall: make build\ntest: "make check"\nlink: tools/bin, none', from), { ...from, install: ['make deps', 'make build'], test: 'make check', link: ['.venv', 'tools/bin'], source: 'agent' });
    assert.deepEqual(recipeFoundIn('install: none\ntest: none', from), { ...from, install: [], test: null, source: 'agent' });
    assert.equal(recipeFoundIn('I could not work it out.', from), undefined);
    assert.equal(recipeFoundIn('install: <a command>\ntest: <the one command>', from), undefined, 'the question\'s own blanks, said back, name nothing');
  });

  test('for real: a project whose tests are a script is installed and tested by the shell, and a script that fails is caught with its output', async () => {
    write('run-tests.sh', 'test -f a.txt && echo "1 passing"\n');
    write('a.txt', 'original\n');
    commit('a project tested by a script');
    write('rules.md', '# Rules\n\ncheck-command: sh run-tests.sh\n', records);
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed', JSON.stringify(runtime.newCore.baselineOf(repo)));
    write('run-tests.sh', 'echo "0 passing, 1 failing: the parser"\nexit 3\n');
    commit('tests that fail');
    const again = await runtime.newCore.runBaseline(repo);
    assert.equal(again.state, 'failed');
    assert.deepEqual(again.missing, ['Its tests do not pass in a fresh copy: `sh run-tests.sh` ended with exit code 3 on the project as it is, before any slice.']);
    assert.match(again.tail ?? '', /0 passing, 1 failing: the parser/);
  });

  test('an explicitly saved source: set recipe whose install succeeds and test command runs and fails stops immediately without manifest fallback or Lead rediscovery', async () => {
    nodeProject();
    await startOn();
    const saved = await runtime.newCore.saveRecipe(repo, { install: ['npm ci'], test: 'npm run test:fast', link: [], copy: ['.env'], ports: [{ name: 'PORT', port: 3000 }], data: [] });
    assert.equal(saved.problem, null);
    assert.equal(runtime.newCore.baselineOf(repo)?.recipe?.source, 'set');

    const asked: string[] = [];
    agentSays = (_folder, text) => (asked.push(text), 'install: npm ci\ntest: npm test');
    ran = [];
    answer = (one) => (one.command === 'npm run test:fast' ? { code: 1, tail: '2 passing\n1 failing: main broken\n' } : {});
    const failed = await runtime.newCore.runBaseline(repo);
    assert.equal(failed.state, 'failed');
    assert.equal(failed.recipe?.source, 'set');
    assert.equal(failed.recipe?.test, 'npm run test:fast');
    assert.deepEqual(failed.missing, ['Its tests do not pass in a fresh copy: `npm run test:fast` ended with exit code 1 on the project as it is, before any slice.']);
    assert.match(failed.tail ?? '', /1 failing: main broken/);
    assert.deepEqual(ran.map((one) => one.command), ['npm ci', 'npm run test:fast'], 'explicit recipe installed and tested once; manifest npm test was never retried');
    assert.deepEqual(asked, [], 'Lead recipe discovery was never spawned for failing tests on main');

    // Boundary: when the explicit recipe's test command cannot start (exit 127), Relay still falls back to manifests/discovery
    ran = [];
    answer = (one) => (one.command === 'npm run test:fast' ? { code: 127, tail: 'sh: fast: command not found\n' } : {});
    const fallback = await runtime.newCore.runBaseline(repo);
    assert.equal(fallback.state, 'passed');
    assert.equal(fallback.recipe?.source, 'manifests');
    assert.equal(fallback.recipe?.test, 'npm test');
    assert.deepEqual(ran.map((one) => one.command), ['npm ci', 'npm run test:fast', 'npm ci', 'npm test']);

    // Boundary: when an explicit recipe's install step fails, Relay still falls back instead of halting on the set recipe
    answer = () => ({});
    const withCustomInstall = await runtime.newCore.saveRecipe(repo, { install: ['npm ci --custom'], test: 'npm run test:fast', link: [], copy: ['.env'], ports: [{ name: 'PORT', port: 3000 }], data: [] });
    assert.equal(withCustomInstall.problem, null);
    ran = [];
    answer = (one) => (one.command === 'npm ci --custom' ? { code: 1, tail: 'custom install failed\n' } : {});
    const installFallback = await runtime.newCore.runBaseline(repo);
    assert.equal(installFallback.state, 'passed');
    assert.equal(installFallback.recipe?.source, 'manifests');
    assert.deepEqual(ran.map((one) => one.command), ['npm ci --custom', 'npm ci', 'npm test']);
  });
});
