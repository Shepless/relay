// test-seconds: 11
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
import { OUTSIDE_SUBJECT } from './folder';
import { stepsNamed, watchFolder } from './seal';

async function waitFor(what: string, check: () => boolean, ms = 20000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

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
  const build = async (lead: Session) => {
    const started = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string };
    await waitFor('the build to end', () => runtime.orchestration.getLoop(started.loopId)?.state !== 'running');
    assert.equal(runtime.orchestration.getLoop(started.loopId)?.state, 'approved');
    return started.runId;
  };
  const subjects = () => git('log', '--format=%s', 'main').split('\n');
  /** The engine with the new core on for the project, and its baseline run. */
  const startOn = async (results: { code: number | null; tail?: string }[] = [{ code: 0 }]) => {
    commands = new ScriptedCommands(results);
    world.commands = commands;
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
  };

  setup(() => {
    world = new TestWorld();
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
    await runtime.newCore.set(repo, false);
    assert.equal(runtime.newCore.on(repo), false);
    assert.equal(runtime.newCore.view(repo), undefined);
  });

  test('a project whose stored flag says off is on after the next start, and its baseline is run', async () => {
    runtime = await world.start();
    await runtime.newCore.set(repo, false);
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

  test('a slice is built in its copy and merged as one commit; what was changed in the folder outside Relay is committed first and said after', async () => {
    await startOn();
    const lead = await open();
    const runId = await build(lead);
    assert.equal(read('a.txt'), 'original\n', 'nothing reached the project folder while it was built');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b, by another tool\n');
    fs.writeFileSync(path.join(repo, 'new.txt'), 'never added\n');
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'added', JSON.stringify(landed));
    assert.deepEqual(landed.files, ['a.txt']);
    assert.equal(landed.into, 'main');
    assert.deepEqual(subjects(), ['feat: add the parser', OUTSIDE_SUBJECT, 'start']);
    assert.equal(git('log', '-1', '--format=%P').split(' ').length, 1, 'one plain commit for the slice');
    assert.equal(git('rev-parse', '--short=7', 'HEAD'), landed.commit);
    assert.match(read('a.txt'), /^built by /);
    assert.equal(read('b.txt'), 'b, by another tool\n');
    assert.equal(git('status', '--porcelain', '--untracked-files=all'), '');
    // The tests ran on the merged result, in Relay's merge copy, not in the project folder
    const merge = commands.calls.at(-1);
    assert.equal(merge?.command, 'npm test');
    assert.match(merge?.cwd ?? '', /worktrees.*\/merge$/);
    assert.equal(commands.calls.some((call) => call.cwd === repo), false, 'nothing is ever run in the project folder');
    // Said afterwards, for the Project page's quiet line and the Git page
    const said = runtime.newCore.view(repo)?.outside ?? [];
    assert.equal(said.length, 1);
    assert.equal(said[0].text, `2 files were changed outside Relay; they were committed as ${git('rev-parse', '--short=7', 'HEAD^')}`);
    assert.deepEqual(said[0].files, ['b.txt', 'new.txt']);
    // Its copy and its branch are gone, and nothing of the merge is left in the project's git
    assert.equal(runtime.worktrees?.list().filter((copy) => copy.state === 'ready').length, 0);
    assert.equal(git('branch', '--list', 'relay/*', 'slice/*'), '');
    await waitFor('the merge to be forgotten', () => git('for-each-ref', 'refs/relay/merged', 'refs/relay/moving') === '');
    assert.notEqual(runtime.orchestration.landedAt(runId), null);
  });

  test('a clash with what is in the project goes to the slice\'s builder, in its copy; the owner is asked nothing', async () => {
    await startOn();
    const lead = await open();
    const runId = await build(lead);
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed outside Relay\n');
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'added', JSON.stringify(landed));
    assert.deepEqual(subjects(), ['feat: add the parser', OUTSIDE_SUBJECT, 'start']);
    assert.match(read('a.txt'), /^built by /, 'as its builder settled it');
    assert.equal(git('status', '--porcelain'), '');
    const tasks = runtime.orchestration.listTasks(runId).map((task) => task.title);
    assert.equal(tasks.some((title) => title.startsWith('Settle a clash')), true, JSON.stringify(tasks));
    assert.deepEqual(runtime.journal.listItems(lead.id).filter((item) => item.kind === 'question'), [], 'nothing was asked');
  });

  test('tests that fail on the merged result go back to the builder with the output; the folder moves only once they pass', async () => {
    // (the baseline's run, the build's own run in its copy, then the merged result after main moves: fails, and passes after the fix)
    await startOn([{ code: 0 }, { code: 0 }, { code: 1, tail: '1 failing\n' }, { code: 0 }]);
    const lead = await open();
    const runId = await build(lead);
    fs.writeFileSync(path.join(repo, 'other.txt'), 'moved main\n');
    git('add', 'other.txt');
    git('commit', '-q', '-m', 'main moved');
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'added', JSON.stringify(landed));
    assert.equal(commands.calls.length, 4);
    assert.deepEqual(subjects(), ['feat: add the parser', 'main moved', 'start']);
    assert.equal(runtime.orchestration.listTasks(runId).some((task) => task.title.startsWith('Fix a failure')), true);
  });

  test('tests that keep failing on the merged result: said with the output and what was tried, and the folder is untouched', async () => {
    await startOn([{ code: 0 }, { code: 0 }, { code: 1, tail: '1 failing\n' }]);
    const lead = await open();
    const runId = await build(lead);
    fs.writeFileSync(path.join(repo, 'other.txt'), 'moved main\n');
    git('add', 'other.txt');
    git('commit', '-q', '-m', 'main moved');
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'tests_failed', JSON.stringify(landed));
    assert.equal(landed.text, '1 failing\n');
    assert.equal(landed.tried?.length, 2);
    assert.deepEqual(subjects(), ['main moved', 'start']);
    assert.equal(read('a.txt'), 'original\n');
    assert.equal(git('status', '--porcelain'), '');
  });

  test('tests that cannot even start on the merged result are the recipe\'s fault, not the slice\'s: its work is kept, nobody is asked to fix it, and the baseline is run again', async () => {
    await startOn([{ code: 0 }, { code: 0 }, { code: 127, tail: 'sh: npm: command not found\n' }]);
    const lead = await open();
    const runId = await build(lead);
    fs.writeFileSync(path.join(repo, 'other.txt'), 'moved main\n');
    git('add', 'other.txt');
    git('commit', '-q', '-m', 'main moved');
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'blocked', JSON.stringify(landed));
    assert.equal(landed.text, "The project's tests could not be run on the merged result: `npm test` could not start in a fresh copy. The slice's work is kept; it is merged once the project's tests run again.");
    assert.deepEqual(subjects(), ['main moved', 'start']);
    assert.equal(runtime.orchestration.listTasks(runId).some((task) => task.title.startsWith('Fix a failure')), false, 'the builder is not sent to fix what is not its fault');
    assert.equal(runtime.worktrees?.list().filter((copy) => copy.state === 'ready').length, 1, 'its copy, with its work, is kept');
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'failed');
    assert.deepEqual(runtime.newCore.baselineOf(repo)?.missing, ['Its tests do not pass in a fresh copy: `npm test` could not start on this computer.']);
    assert.match(runtime.newCore.holds(repo, 'x.md') ?? '', /^Nothing is built in this project until/);
  });

  test('the project\'s hooks do not run for anything Relay commits, in the copy or in the folder; its rule for commit messages is only ever asked about a message, on a file of the message alone, and stops nothing', async () => {
    const ran = path.join(world.dir, 'hook-ran');
    for (const hook of ['pre-commit', 'commit-msg', 'post-checkout', 'post-merge']) {
      fs.writeFileSync(path.join(repo, '.git', 'hooks', hook), `#!/bin/sh\necho ${hook} "$1" >> "${ran}"\nexit 1\n`);
      fs.chmodSync(path.join(repo, '.git', 'hooks', hook), 0o755);
    }
    await startOn();
    assert.deepEqual(runtime.newCore.baselineOf(repo)?.hooks, ['commit-msg', 'post-checkout', 'post-merge', 'pre-commit'], 'the baseline says which hooks Relay skips');
    const lead = await open();
    const runId = await build(lead);
    fs.writeFileSync(path.join(repo, 'b.txt'), 'b, outside\n');
    const landed = await runtime.land(runId);
    assert.equal(landed.state, 'added', JSON.stringify(landed));
    // (a commit of git's own would have given the hook `.git/COMMIT_EDITMSG`, and run pre-commit before it)
    const lines = fs.readFileSync(ran, 'utf8').trim().split('\n');
    assert.ok(lines.every((line) => /^commit-msg \S*relay-msg-[^/]+\/COMMIT_EDITMSG$/.test(line)), `hooks ran: ${lines.join(' | ')}`);
    assert.deepEqual(subjects().slice(0, 2), ['feat: add the parser', OUTSIDE_SUBJECT], 'refused by a rule that takes nothing, and committed all the same');
  });

  test('a chat in the project folder only looks there: a change it asks for is refused, and a file its steps changed anyway is put back', async () => {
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
    assert.deepEqual(items.filter((item) => item.payload.noticeKind === 'read_only_put_back').map((item) => item.payload.files), [['a.txt', 'made.txt']]);
    // What no step named cannot be told from another tool's work: left, said, and committed as an outside change at the next merge
    assert.equal(read('unnamed.txt'), 'no step named this\n');
    assert.deepEqual(items.filter((item) => item.kind === 'edits').map((item) => (item.payload.files as { path: string }[]).map((file) => file.path)), [['unnamed.txt']]);
    assert.equal(world.warnings('session.project_folder_put_back').length, 1);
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
