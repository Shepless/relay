// test-seconds: 4
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { keepOffKeychain } from './main/keychain';
import { warmToClose } from './warmChats';
import { directLaunch, forgetPrograms, npxProgram } from '../config/directLaunch';
import { DEFAULT_AGENTS } from '../shared/settings';
import { inGuarded, unsafeToWorkIn, workingFolder } from '../runtime/processes/workingFolder';
import { NodeProcessSpawner } from '../runtime/processes/ProcessSpawner';
import { heldOf, stateOf } from '../runtime/core/sliceLog';
import { useRecordsRoot } from '../runtime/records';
import type { Runtime } from '../runtime/Runtime';
import { TestWorld } from '../runtime/testing/harness';
import { screenViews } from '../plan/views';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** The owner's morning (docs/plans/performance.md, "Owner's morning, 2026-11-30"): the rules, each on its own. */
suite('The owner\'s morning: what Relay keeps running, and what it never asks', () => {
  test('Relay never asks for the macOS keychain: Chromium is given a stand-in keychain on macOS, set before the app is ready', () => {
    const switches: string[] = [];
    const app = { commandLine: { appendSwitch: (name: string) => void switches.push(name) } };
    assert.equal(keepOffKeychain(app, 'darwin'), true);
    assert.deepEqual(switches, ['use-mock-keychain']);
    assert.equal(keepOffKeychain(app, 'linux'), false);
    assert.deepEqual(switches, ['use-mock-keychain']);
    // (in the main process, before anything waits for the app to be ready)
    const main = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'app', 'main', 'main.ts'), 'utf8');
    const set = main.indexOf('keepOffKeychain(app)');
    assert.ok(set > 0, 'the main process sets it');
    assert.ok(set < main.indexOf('app.whenReady('), 'before app.whenReady');
    assert.doesNotMatch(main, /safeStorage/);
  });

  test('an agent or a tool never starts in the home folder, a guarded folder or none: in the project, a copy, or Relay\'s own empty folder', async () => {
    const home = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'home-')));
    const own = path.join(home, 'probe');
    const project = path.join(home, 'Development', 'calc');
    const inDocuments = path.join(home, 'Documents', 'notes-app');
    for (const folder of [home, path.join(home, 'Documents'), path.join(home, 'Desktop'), path.join(home, 'Downloads'), '/', undefined, null, '']) {
      assert.equal(workingFolder(folder, home, own), own, String(folder));
    }
    assert.equal(fs.statSync(own).isDirectory(), true, 'made when first needed');
    // (a project is worked in where it is, even one the owner keeps inside Documents: that is the project)
    assert.equal(workingFolder(project, home, own), project);
    assert.equal(workingFolder(inDocuments, home, own), inDocuments);
    assert.deepEqual([unsafeToWorkIn(path.join(home, 'Documents'), home), unsafeToWorkIn(inDocuments, home)], [true, false]);
    assert.deepEqual([inGuarded(path.join(home, 'Documents', 'x.md'), home), inGuarded(path.join(home, '.config', 'x'), home), inGuarded(project, home)], [true, false, false]);
    fs.rmSync(home, { recursive: true, force: true });
    // Every spawn goes through it: given the real home folder (or none), a process starts in Relay's own folder
    for (const cwd of [os.homedir(), undefined]) {
      const child = new NodeProcessSpawner().spawn({ command: '/bin/pwd', args: [], cwd, shell: 'none' });
      const said = await new Promise<string>((resolve) => {
        let out = '';
        child.stdout.on('data', (data: Buffer) => (out += String(data)));
        void child.exited.then(() => resolve(out.trim()));
      });
      assert.notEqual(fs.realpathSync(said), fs.realpathSync(os.homedir()), String(cwd));
      assert.equal(fs.realpathSync(said), fs.realpathSync(path.join(os.tmpdir(), 'relay-probe')));
    }
    // (and nothing in Relay itself names the home folder as where a probe runs)
    const subscriptions = fs.readFileSync(path.join(__dirname, '..', '..', 'src', 'plan', 'subscriptions.ts'), 'utf8');
    assert.doesNotMatch(subscriptions, /homedir\(\)/);
  });

  test('one limit on warm chats for the whole app: of every engine\'s idle open chats the five most recently used stay, and each engine is told which of its own to close', () => {
    const chats = (engine: string, ...at: number[]) => at.map((lastActivity, n) => ({ id: `${engine}${n}`, lastActivity }));
    const byEngine = new Map([
      ['a', chats('a', 10, 50, 90)],
      ['b', chats('b', 20, 60, 80, 100)],
      ['c', chats('c', 30)],
    ]);
    const close = warmToClose(byEngine, 5);
    assert.deepEqual(Object.fromEntries(close), { a: ['a0'], b: ['b0'], c: ['c0'] });
    assert.deepEqual([...warmToClose(new Map([['a', chats('a', 1, 2)]]), 5)], [], 'under the limit, nothing');
  });

  test('Claude Code starts straight from the package npx already has, at the version asked for; any other command, or none at hand, is as set', () => {
    forgetPrograms();
    const npm = fs.mkdtempSync(path.join(os.tmpdir(), 'npm-'));
    const put = (folder: string, version: string) => {
      const dir = path.join(npm, '_npx', folder, 'node_modules', '@agentclientprotocol', 'claude-agent-acp');
      fs.mkdirSync(path.join(dir, 'dist'), { recursive: true });
      fs.writeFileSync(path.join(dir, 'package.json'), JSON.stringify({ version, bin: { 'claude-agent-acp': 'dist/index.js' } }));
      fs.writeFileSync(path.join(dir, 'dist', 'index.js'), '');
      return path.join(dir, 'dist', 'index.js');
    };
    put('aaa', '0.108.1');
    const wanted = put('bbb', '0.113.0');
    const claude = DEFAULT_AGENTS['Claude Code'];
    assert.deepEqual(directLaunch(claude.command, claude.args, { npmHome: npm }), { command: 'node', args: [wanted] });
    // (another version is not taken for it; one npx has not fetched starts through npx)
    assert.equal(npxProgram('@agentclientprotocol/claude-agent-acp@0.200.0', { npmHome: npm }), null);
    assert.deepEqual(directLaunch('npx', ['@agentclientprotocol/claude-agent-acp@0.200.0'], { npmHome: npm }), { command: 'npx', args: ['@agentclientprotocol/claude-agent-acp@0.200.0'] });
    // (a version range, or the owner's own command, is left as it is)
    assert.deepEqual(directLaunch('npx', ['@agentclientprotocol/claude-agent-acp@latest'], { npmHome: npm }), { command: 'npx', args: ['@agentclientprotocol/claude-agent-acp@latest'] });
    assert.deepEqual(directLaunch('/opt/claude-acp', ['--x'], { npmHome: npm }), { command: '/opt/claude-acp', args: ['--x'] });
    fs.rmSync(npm, { recursive: true, force: true });
    forgetPrograms();
  });
});

suite('The owner\'s morning: chats are closed when their work is done, and the Dashboard reads only what it shows', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
  });
  teardown(async () => {
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('a slice built by the new core starts no Lead; its knowledge check\'s chat is closed when it ends; its reviewer, whose step has ended, is closed at the next trim', async () => {
    fs.mkdirSync(path.join(world.dir, 'ws'));
    const repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.commands = { run: async () => ({ code: 0, timedOut: false, tail: '' }) };
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built\n' }, unless: 'what it does now' }];
    world.agents.Critic.onDispatch = [{ relay: { tool: 'verdict', args: { verdict: 'approve' } } }];
    world.agents.Docs = {};
    const check = JSON.stringify({ steps: [{ say: 'Nothing to change.' }] });
    world.upkeepHost = {
      afterJob: async () => ({ fixed: [], tasks: [{ topic: 'ingest', kind: 'quick', agent: 'Docs', title: 'Knowledge: quick check', spec: check, dir: '.relay/knowledge', route: { runner: 'Tool', runnerKind: 'generic', why: 'quick', tag: 'quick' } }] }),
      finished: async () => undefined,
      resultOf: () => 'still_true',
    };
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    const spec = '.relay/milestones/m1/01-parser.md';
    const started = await runtime.request('slice.start', { specPath: spec, cwd: repo, agentName: 'Lead' });
    assert.equal(started.ok, true);
    const record = () => runtime.sliceRecords.get(repo, spec);
    await waitFor('the slice to be merged', () => !!record() && (stateOf(runtime.pipeline.log.of(record()?.id as string)) === 'merged' || heldOf(runtime.pipeline.log.of(record()?.id as string))?.kind === 'owner'), 60000);
    assert.equal(stateOf(runtime.pipeline.log.of(record()?.id as string)), 'merged');
    // No Lead was started for it: its chat is written, its agent never ran
    const lead = runtime.orchestration.getRun(record()?.runId as string)?.coordinatorSessionId as string;
    assert.equal(runtime.sessions.isLive(lead), false);
    assert.equal(runtime.journal.listTurns(lead).length, 0);
    // The knowledge check's chat is closed as soon as it has ended
    await waitFor('the knowledge check', () => runtime.journal.listSessions().some((session) => session.agentName === 'Docs'), 20000);
    await runtime.upkeep.quiet();
    const docs = runtime.journal.listSessions().filter((session) => session.agentName === 'Docs');
    assert.equal(docs.some((session) => runtime.sessions.isLive(session.id)), false);
    // The reviewer gave its verdict: at the next trim it is closed, though nothing more is asked of it
    const reviewers = runtime.journal.listSessions().filter((session) => session.agentName === 'Critic');
    assert.ok(reviewers.length > 0);
    await runtime.trimIdle();
    assert.equal(reviewers.some((session) => runtime.sessions.isLive(session.id)), false);
  });

  test('copies finished jobs left behind are removed once, a while after start; one a slice\'s record stands for is kept', async () => {
    fs.mkdirSync(path.join(world.dir, 'ws'));
    const repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    runtime = await world.start();
    const worktrees = runtime.worktrees as NonNullable<Runtime['worktrees']>;
    const job = (objective: string, specPath?: string) => {
      const chat = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'fake', cwd: repo });
      const made = runtime.orchestrator.runCreate(chat.id, { objective, ...(specPath ? { specPath } : {}) });
      assert.ok(made.ok);
      return made.value.runId as string;
    };
    const left = job('an old job');
    const kept = job('a slice stopped with its work kept', '.relay/milestones/m1/01-a.md');
    const copies: string[] = [];
    for (const runId of [left, kept]) {
      const copy = await worktrees.create({ folder: repo, label: runId, runId });
      assert.ok(copy.ok);
      runtime.orchestration.setRunWorktree(runId, copy.value.id);
      copies.push(copy.value.id);
      runtime.orchestration.setRunState(runId, 'stopped');
    }
    // (the second is a slice's: its record stands for that job)
    assert.equal(runtime.sliceRecords.get(repo, '.relay/milestones/m1/01-a.md')?.runId, kept);
    assert.deepEqual(await runtime.removeLeftoverCopies(), [], 'not while the job ended under an hour ago');
    world.time += 2 * 60 * 60_000;
    assert.deepEqual(await runtime.removeLeftoverCopies(), [copies[0]]);
    assert.equal(worktrees.get(copies[0])?.state, 'removed');
    assert.equal(worktrees.get(copies[1])?.state, 'ready');
  });

  test('on a store of 600 chats with big first messages, a tool call makes no Dashboard build, and a build reads nothing of a done chat it does not show, nor anyone\'s first message', async () => {
    runtime = await world.start();
    const big = 'x'.repeat(200 * 1024);
    const ids: string[] = [];
    runtime['core'].transaction(() => {
      for (let n = 0; n < 600; n++) {
        const session = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'fake', cwd: world.dir });
        runtime.journal.setSessionState(session.id, 'idle');
        runtime.journal.upsertItem({ sessionId: session.id, kind: 'user_message', payload: { text: `Chat ${n}: ${big}` } });
        ids.push(session.id);
      }
    });
    // (all but the last 20 are done)
    for (const id of ids.slice(0, 580)) {
      await runtime.request('session.setDone', { sessionId: id, done: true });
    }
    // Kept on the chat once: its first line, never its first message read again
    assert.equal(runtime.journal.getSession(ids[0])?.firstLine?.startsWith('Chat 0: xxx'), true);
    assert.equal(runtime.journal.getSession(ids[0])?.firstLine?.length, 400);
    let builds = 0;
    const request = runtime.request.bind(runtime);
    runtime.request = ((name: string, params: unknown) => (name === 'dashboard.get' && builds++, request(name as never, params as never))) as typeof runtime.request;
    const read = new Set<string>();
    const journal = runtime.journal as unknown as Record<string, (...args: unknown[]) => unknown>;
    for (const method of ['openQuestions', 'lastOfKind', 'firstOfKind', 'listTurns']) {
      const was = journal[method].bind(runtime.journal);
      journal[method] = (...args: unknown[]) => (read.add(`${method}:${String(args[0])}`), was(...args));
    }
    const views = screenViews({ runtime, handler: () => undefined });
    const stop = views.watch('dashboard', () => undefined);
    const stopChanges = runtime.onChange((event) => views.changed(event));
    await waitFor('the first Dashboard', () => builds > 0);
    await new Promise((resolve) => setTimeout(resolve, 150));
    const first = builds;
    // Nothing of the done chats it does not show was read; no first message was read at all
    const listed = (await request('dashboard.get', {})) as { ok: true; value: { recent: { sessionId: string }[]; yourTurn: { sessionId: string }[]; now: { sessionId: string }[] } };
    const shown = new Set([...listed.value.recent, ...listed.value.yourTurn, ...listed.value.now].map((work) => work.sessionId));
    assert.equal(listed.value.recent.length, 12);
    assert.deepEqual([...read].filter((key) => !shown.has(key.split(':')[1])), []);
    assert.equal([...read].some((key) => key.startsWith('firstOfKind:')), false);
    assert.ok(new Set([...read].map((key) => key.split(':')[1])).size <= 32, 'the 20 open chats and the 12 recent done ones, at most');
    // A tool call in an open chat: no Dashboard build
    runtime.journal.upsertItem({ sessionId: ids[599], kind: 'tool_call', payload: { toolCallId: 'x', title: 'Read a file', status: 'completed' } });
    await new Promise((resolve) => setTimeout(resolve, 200));
    assert.equal(builds, first);
    stop();
    stopChanges();
    views.dispose();
  });
});
