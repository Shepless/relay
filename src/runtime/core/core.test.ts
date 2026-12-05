// test-seconds: 3
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import { NodeGitRunner } from '../git/Git';
import { useRecordsRoot } from '../records';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
import { ScriptedCommands, TestWorld } from '../testing/harness';
import { lookCopyPath } from './lookCopy';
import { stepsNamed, watchFolder } from './seal';

const script = (...steps: Record<string, unknown>[]) => JSON.stringify({ steps });
const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });

/**
 * A project with the new core on, built and merged through the engine with scripted agents (docs/plans/relay-core.md,
 * stage 1). The project is a real repository; its records are kept outside it, as the app keeps them.
 */
suite('The new core: a project it is on for', function () {
  this.timeout(90000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  let commands: ScriptedCommands;
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const read = (file: string) => fs.readFileSync(path.join(repo, file), 'utf8');
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: repo }));
  /** The engine with the new core on for the project, and its baseline run. */
  const startOn = async (results: { code: number | null; tail?: string }[] = [{ code: 0 }]) => {
    commands = new ScriptedCommands(results);
    world.commands = commands;
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
  };

  const savedHome = process.env.RELAY_HOME;
  setup(() => {
    world = new TestWorld();
    process.env.RELAY_HOME = path.join(fs.realpathSync(world.dir), 'home');
    world.ticking = true;
    world.permissions = 'auto';
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const records = path.join(fs.realpathSync(world.dir), 'records');
    useRecordsRoot((project) => (project === repo ? records : path.join(project, '.relay')));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'package.json'), JSON.stringify({ name: 'scratch', scripts: { test: 'node test.js' } }));
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
  });
  teardown(async () => {
    if (savedHome === undefined) {
      delete process.env.RELAY_HOME;
    } else {
      process.env.RELAY_HOME = savedHome;
    }
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  test('the flag: on once adopted, and across a restart; a folder inside the project is the project', async () => {
    runtime = await world.start();
    assert.equal(runtime.newCore.on(repo), false, 'a folder that is not adopted is not on');
    world.commands = new ScriptedCommands([{ code: 0 }]);
    await runtime.newCore.decideDefault(repo);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.on(repo), true);
    assert.equal(runtime.newCore.on(path.join(repo, 'sub', 'folder')), true, 'a folder inside the project is the project');
    assert.equal(runtime.newCore.on(world.dir), false);
    assert.equal(await runtime.newCore.mainOf(repo), 'main');
    await runtime.shutdown();
    runtime = await world.start();
    assert.equal(runtime.newCore.on(repo), true);
    assert.equal(runtime.newCore.view(repo)?.main, 'main');
  });

  test('a project whose stored flag says off is on after the next start, and its baseline is run', async () => {
    runtime = await world.start();
    // (the flag as a version that could turn it off left it)
    runtime.projectState.set(`newCore:${fs.realpathSync(repo)}`, { on: false, main: 'main' });
    await runtime.shutdown();
    world.commands = new ScriptedCommands([{ code: 0 }]);
    runtime = await world.start();
    assert.equal(runtime.newCore.on(repo), false);
    await runtime.newCore.decideDefault(repo);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.on(repo), true);
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
  });

  test('a new project is on from the start', async () => {
    world.commands = new ScriptedCommands([{ code: 0 }]);
    runtime = await world.start();
    await runtime.newCore.decideDefault(repo);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.on(repo), true);
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
  });

  test('a chat that only looks works in its own copy: a change it asks for is refused, and nothing reaches the project folder, so nothing is put back', async () => {
    await startOn();
    const coder = await open('Coder');
    value(
      runtime.sessions.send(coder.id, {
        source: 'user',
        text: script({ permission: { id: 'p1', title: 'Edit a.txt', kind: 'edit' } }, { tool: { id: 't1', title: `sed -i s/original/changed/ ${path.join(repo, 'a.txt')}`, kind: 'execute', status: 'completed' } }, { write: { path: 'a.txt', text: 'changed by a chat\n' } }, { tool: { id: 't2', title: 'Write made.txt', kind: 'other', status: 'completed' } }, { write: { path: 'made.txt', text: 'made by a chat\n' } }, { write: { path: 'unnamed.txt', text: 'no step named this\n' } }),
      }),
    );
    await runtime.sessions.settled(coder.id);
    const items = runtime.journal.listItems(coder.id);
    assert.equal(items.some((item) => item.kind === 'assistant_message' && String(item.payload.text).includes('permission: reject')), true, 'the change it asked for was refused');
    assert.equal(read('a.txt'), 'original\n');
    assert.equal(fs.existsSync(path.join(repo, 'made.txt')), false);
    assert.equal(fs.existsSync(path.join(repo, 'unnamed.txt')), false);
    assert.deepEqual(items.filter((item) => item.payload.noticeKind === 'read_only_put_back'), []);
    assert.deepEqual(items.filter((item) => item.kind === 'edits'), []);
    assert.equal(world.warnings('session.project_folder_put_back').length, 0);
    // what its steps wrote is in its own copy; a helper of the chat has a copy of its own too, and deleting the chat takes both
    const home = process.env.RELAY_HOME as string;
    const copy = lookCopyPath(home, repo, coder.id);
    assert.equal(fs.readFileSync(path.join(copy, 'made.txt'), 'utf8'), 'made by a chat\n');
    const helper = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: repo, parentSessionId: coder.id }));
    value(runtime.sessions.send(helper.id, { source: 'user', text: script({ write: { path: 'helper.txt', text: 'h\n' } }) }));
    await runtime.sessions.settled(helper.id);
    const helperCopy = lookCopyPath(home, repo, helper.id);
    assert.equal(fs.existsSync(path.join(helperCopy, 'helper.txt')), true);
    assert.equal(fs.existsSync(path.join(repo, 'helper.txt')), false);
    // (a helper idle for long is retired through the engine: its copy goes, and is made again at its next reply)
    assert.equal((await runtime.retireIdle(0)).includes(helper.id), true);
    assert.equal(fs.existsSync(helperCopy), false);
    value(await runtime.sessions.resume(helper.id));
    value(runtime.sessions.send(helper.id, { source: 'user', text: script({ write: { path: 'again.txt', text: 'a\n' } }) }));
    await runtime.sessions.settled(helper.id);
    assert.equal(fs.existsSync(path.join(helperCopy, 'again.txt')), true);
    assert.equal((await runtime.request('session.delete', { sessionId: coder.id })).ok, true);
    assert.equal(fs.existsSync(copy), false);
    assert.equal(fs.existsSync(helperCopy), false);
  });

  test('a chat that may change the project, and a chat in a slice\'s copy, have no copy of the project', async () => {
    await startOn();
    const home = process.env.RELAY_HOME as string;
    const mine = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: repo, mayChange: true }));
    const inSlice = value(await runtime.sessions.open({ agentName: 'Coder', runnerKind: 'generic', cwd: repo, worktreeId: 'slice-copy' }));
    for (const chat of [mine, inSlice]) {
      value(runtime.sessions.send(chat.id, { source: 'user', text: script({ write: { path: `${chat.id}.txt`, text: 'x\n' } }) }));
      await runtime.sessions.settled(chat.id);
      assert.equal(fs.existsSync(lookCopyPath(home, repo, chat.id)), false);
    }
  });

  test('with the new core off, the same chat changes the folder as before', async () => {
    runtime = await world.start();
    const coder = await open('Coder');
    value(runtime.sessions.send(coder.id, { source: 'user', text: script({ tool: { id: 't1', title: 'Write a.txt', kind: 'other', status: 'completed' } }, { write: { path: 'a.txt', text: 'changed by a chat\n' } }) }));
    await runtime.sessions.settled(coder.id);
    assert.equal(read('a.txt'), 'changed by a chat\n');
  });

  test('a slice merged while a chat replies is never taken for the chat\'s change, and a file the chat changed is put back as the merge left it', async () => {
    runtime = await world.start();
    const runner = new NodeGitRunner();
    const before = (await runtime.changes.snapshot(repo)) as string;
    const after = await watchFolder(runner, runtime.changes, repo);
    // (during the reply: a merge moves the folder forward, changing a.txt and b.txt; the agent then writes b.txt itself)
    fs.writeFileSync(path.join(repo, 'a.txt'), 'merged\n');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b, merged\n');
    git('commit', '-q', '-am', 'a slice');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b, by the agent\n');
    const files = await runtime.changes.diff(repo, before, (await runtime.changes.snapshot(repo)) as string);
    assert.deepEqual(files.map((file) => file.path), ['a.txt', 'b.txt']);
    const done = await after({ before, files, steps: [JSON.stringify({ title: 'Edit b.txt' })] });
    assert.deepEqual(done, { back: ['b.txt'], left: [] });
    assert.equal(read('a.txt'), 'merged\n');
    assert.equal(read('b.txt'), 'b, merged\n', 'as the merge left it, not as it was before the merge');
    assert.equal(git('status', '--porcelain'), '');
  });

  test('a step names a file by its full path or by its path from the folder, never by part of another name', () => {
    assert.equal(stepsNamed(['{"title":"Edit /p/src/a.ts"}'], '/p', 'src/a.ts'), true);
    assert.equal(stepsNamed(['{"title":"Edit src/a.ts"}'], '/p', 'src/a.ts'), true);
    assert.equal(stepsNamed(['{"path":"a.txt"}'], '/p', 'a.txt'), true);
    assert.equal(stepsNamed(['{"title":"cat ./a.txt"}'], '/p', 'a.txt'), true);
    assert.equal(stepsNamed(['{"title":"Edit data.txt"}'], '/p', 'a.txt'), false);
    assert.equal(stepsNamed(['{"title":"Edit a.txt.bak"}'], '/p', 'a.txt'), false);
    assert.equal(stepsNamed([], '/p', 'a.txt'), false);
  });
});
