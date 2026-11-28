import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import { callTool, describeTools } from '../../runtime/orchestration/tools';
import type { Runtime } from '../../runtime/Runtime';
import type { Outcome } from '../../runtime/store/StoreCore';
import { ScriptedCommands, TestWorld } from '../../runtime/testing/harness';

/**
 * Several projects kept apart (docs/plans/relay-app.md, A.12): each project's engine has its own store and its own
 * tool server, so an agent of one project can't see or change another's work, even with its ids.
 */
suite('Projects kept apart', function () {
  this.timeout(30000);
  let one: TestWorld;
  let two: TestWorld;
  setup(() => {
    one = new TestWorld();
    two = new TestWorld();
    // (the test worlds count ids from 1; real ids never repeat across projects, so these must not either)
    let counter = 0;
    two.ids.next = () => `two-${++counter}`;
  });
  teardown(async () => {
    await one.shutdown();
    await two.shutdown();
  });
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (runtime: Runtime, world: TestWorld): Promise<Session> => value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: world.dir }));

  test("an agent's tool call with another project's ids is refused, and one project's tool server turns away another's agents", async () => {
    const first = await one.start();
    const second = await two.start();
    const leadOne = await open(first, one);
    const leadTwo = await open(second, two);
    const { runId } = value(first.orchestrator.runCreate(leadOne.id, { objective: 'ship' })) as { runId: string };

    // A run of the first project is unknown to the second, even to its own Lead
    const task = await callTool(second.tools, leadTwo.id, 'task_create', { runId, title: 'build it', spec: 'the spec', role: 'build' });
    assert.equal(task.isError, true, task.text);
    assert.equal(second.orchestration.getRun(runId), undefined);
    // An agent of the first project is nobody to the second: no tools, and every call refused
    assert.deepEqual(describeTools(second.tools, leadOne.id), []);
    assert.deepEqual(await callTool(second.tools, leadOne.id, 'run_create', { objective: 'x' }), { text: 'Refused: you have no tool named run_create.', isError: true });

    // Each project's tool server has its own secret: the first's is turned away by the second
    const server = (runtime: Runtime) => (runtime as unknown as { toolServer: { url: string; token: string } }).toolServer;
    assert.notEqual(server(first).token, server(second).token);
    assert.notEqual(server(first).url, server(second).url);
    const asked = await fetch(server(second).url, { method: 'POST', body: JSON.stringify({ token: server(first).token, caller: leadOne.id, method: 'list' }) });
    assert.equal(asked.status, 401);
    const own = await fetch(server(second).url, { method: 'POST', body: JSON.stringify({ token: server(second).token, caller: leadOne.id, method: 'list' }) });
    assert.deepEqual(await own.json(), { tools: [] }, "with the right secret, the other project's agent still has no tools here");
  });

  test('two projects building a slice at the same time: each lands only in its own repository, from its own copies', async () => {
    const waitFor = async (what: string, check: () => boolean, ms = 30000) => {
      const deadline = Date.now() + ms;
      while (!check()) {
        assert.ok(Date.now() < deadline, `timed out waiting for ${what}`);
        await new Promise((resolve) => setTimeout(resolve, 20));
      }
    };
    /** A project in git with one file, an agent that builds it, and one that approves. */
    const project = (world: TestWorld, name: string) => {
      const repo = path.join(world.dir, name);
      fs.mkdirSync(path.join(repo, '.relay'), { recursive: true });
      const real = fs.realpathSync(repo);
      const git = (...args: string[]) => execFileSync('git', args, { cwd: real, encoding: 'utf8' });
      git('init', '-q', '-b', 'main');
      git('config', 'user.email', 'test@localhost');
      git('config', 'user.name', 'Test');
      fs.writeFileSync(path.join(real, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
      fs.writeFileSync(path.join(real, 'a.txt'), 'original\n');
      git('add', '-A');
      git('commit', '-q', '-m', 'start');
      world.ticking = true;
      world.commands = new ScriptedCommands([{ code: 0 }, { code: 0 }, { code: 0 }]);
      world.permissions = 'auto';
      world.autoMerge = true;
      world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: `built in ${name}\n` } }, { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', files: ['a.txt'] } } }];
      world.agents.Critic.onDispatch = [{ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', verdict: 'approved' } } }];
      return { repo: real, git };
    };
    const a = project(one, 'alpha');
    const b = project(two, 'beta');
    const first = await one.start();
    const second = await two.start();
    const spec = '.relay/milestones/v1/numbers.md';
    const build = async (runtime: Runtime, repo: string) => {
      const lead = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
      return (value(runtime.reviewLoop.start(lead.id, { title: 'Add numbers', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { runId: string }).runId;
    };
    // Both at once
    const [runA, runB] = await Promise.all([build(first, a.repo), build(second, b.repo)]);
    await Promise.all([
      waitFor('alpha\'s slice to be done', () => first.sliceRecords.get(a.repo, spec)?.state === 'done'),
      waitFor('beta\'s slice to be done', () => second.sliceRecords.get(b.repo, spec)?.state === 'done'),
    ]);
    // Each project has its own work, and only its own
    assert.equal(fs.readFileSync(path.join(a.repo, 'a.txt'), 'utf8'), 'built in alpha\n');
    assert.equal(fs.readFileSync(path.join(b.repo, 'a.txt'), 'utf8'), 'built in beta\n');
    const mergeA = first.sliceRecords.get(a.repo, spec)?.mergeCommit as string;
    const mergeB = second.sliceRecords.get(b.repo, spec)?.mergeCommit as string;
    assert.match(a.git('log', '--format=%h', '-5'), new RegExp(`^${mergeA}$`, 'm'));
    assert.doesNotMatch(a.git('log', '--all', '--format=%h'), new RegExp(`^${mergeB}$`, 'm'), "beta's merge is not in alpha");
    assert.doesNotMatch(b.git('log', '--all', '--format=%h'), new RegExp(`^${mergeA}$`, 'm'), "alpha's merge is not in beta");
    // Each run, and each copy it worked in, is its own project's: unknown to the other
    assert.equal(second.orchestration.getRun(runA), undefined);
    assert.equal(first.orchestration.getRun(runB), undefined);
    const copies = (runtime: Runtime) => runtime.worktrees?.list().map((copy) => copy.path) ?? [];
    assert.ok(copies(first).every((copy) => !copies(second).includes(copy)), 'no copy is shared');
  });
});
