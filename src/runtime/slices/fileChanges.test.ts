import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome, StoreCore } from '../store/StoreCore';
import { ScriptedCommands, TestWorld } from '../testing/harness';

async function waitFor(what: string, check: () => boolean, ms = 15000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}
const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });

suite('The record of the work: each file changed, by whom, for which task, and why', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const spec = '.relay/milestones/v1/parser.md';
  const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  const open = async (agentName = 'Lead'): Promise<Session> => value(await runtime.sessions.open({ agentName, runnerKind: 'generic', cwd: repo }));

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    // The builder's first try explains one of its two files (and names one it never changed); the review sends it
    // back once; its second try, in the same chat, explains its one file
    const built = path.join(world.dir, 'built-once');
    const reviewed = path.join(world.dir, 'reviewed-once');
    world.agents.Coder.onDispatch = [
      { write: { path: 'a.txt', text: 'first\n' }, first: built },
      { write: { path: 'notes.txt', text: 'notes\n' }, first: built },
      { ...report({ files: ['a.txt', 'notes.txt'], changes: [{ file: 'a.txt', why: 'Adds the parser.' }, { file: 'ghost.txt', why: 'Never changed.' }] }), first: built },
      { write: { path: 'a.txt', text: 'second\n' }, later: built },
      { ...report({ changes: [{ file: './a.txt', why: 'Handles empty input, as the review asked.' }] }), later: built },
    ];
    world.agents.Critic.onDispatch = [
      { ...report({ verdict: 'changes_needed', summary: 'Handle empty input.' }), first: reviewed },
      { ...report({ verdict: 'approved' }), later: reviewed },
    ];
  });
  teardown(() => world.shutdown());

  test('each turn that changed files is recorded with its agent and task; reasons come from the report; the slice commit lists them; deleting the chat keeps it all', async () => {
    world.commands = new ScriptedCommands([{ code: 0, tail: '  3 passing\n' }, { code: 0, tail: '  4 passing\n' }, { code: 0, tail: '  4 passing\n' }]);
    world.permissions = 'auto';
    world.autoMerge = true;
    runtime = await world.start();
    const lead = await open();
    const { loopId, runId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string; runId: string };
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    const builds = runtime.orchestration.listTasks(runId).filter((task) => task.role === 'build');
    assert.equal(builds.length, 2);
    const coder = runtime.orchestration.listDispatches(builds[0].id)[0].sessionId as string;
    // (one chat for both tries: the later turn carries the later task)
    assert.equal(runtime.orchestration.listDispatches(builds[1].id)[0].sessionId, coder);
    const sliceId = runtime.sliceRecords.get(repo, spec)?.id;
    const rows = runtime.fileChanges.ofRun(runId);
    assert.deepEqual(
      rows.map((row) => [row.agent, row.taskId, row.sessionId, row.path, row.added, row.removed, row.why, row.sliceId, row.project]),
      [
        ['Coder', builds[0].id, coder, 'a.txt', 1, 1, 'Adds the parser.', sliceId, repo],
        ['Coder', builds[0].id, coder, 'notes.txt', 1, 0, null, sliceId, repo],
        ['Coder', builds[1].id, coder, 'a.txt', 1, 1, 'Handles empty input, as the review asked.', sliceId, repo],
      ],
    );
    assert.equal(new Set(rows.map((row) => row.turnId)).size, 2);
    // (a file named but never changed is left out; nothing was sent back for the one not explained: two goes, one each)
    assert.equal(rows.some((row) => row.path === 'ghost.txt'), false);
    assert.deepEqual(builds.map((task) => runtime.orchestration.listDispatches(task.id).length), [1, 1]);
    // The slice's one commit says, file by file, who changed it and why
    const merge = runtime.sliceRecords.get(repo, spec)?.mergeCommit as string;
    assert.equal(git('log', '-1', '--format=%B', merge).trim(), ['Add the parser', '', '- a.txt (Coder): Adds the parser. Try 2: Handles empty input, as the review asked.', '- notes.txt (Coder): no reason given'].join('\n'));

    // Deleting the chat removes the conversation, not the record of the work
    await runtime.reviewLoop.quiet();
    await runtime.orchestrator.quiet();
    await runtime.sessions.settled(lead.id);
    const core = (runtime as unknown as { core: StoreCore }).core;
    const counts = () => ['runs', 'tasks', 'dispatches', 'reviews', 'checks', 'loops', 'file_changes', 'slice_evidence'].map((table) => core.get<{ n: number }>(`SELECT COUNT(*) AS n FROM ${table}`)?.n ?? 0);
    const before = counts();
    assert.equal(before.every((n) => n > 0), true, before.join(' '));
    const removed = await runtime.request('session.delete', { sessionId: lead.id });
    assert.equal(removed.ok, true);
    assert.deepEqual(counts(), before);
    assert.deepEqual(runtime.journal.listSessions().map((session) => session.id), []);
    assert.deepEqual([runtime.journal.listItems(lead.id).length, runtime.journal.listItems(coder).length, runtime.journal.getSession(coder)], [0, 0, undefined]);
    assert.deepEqual(runtime.fileChanges.ofRun(runId).map((row) => row.why), rows.map((row) => row.why));
    // (asked again, it is not there to delete)
    assert.equal((await runtime.request('session.delete', { sessionId: lead.id })).ok, false);
  });

  test('one writer at a time in a copy: a second builder is refused while one is at work in it; a reviewer is not', async () => {
    world.permissions = 'auto';
    world.agents.Coder.onDispatch = [{ wait: 1500 }, report()];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
    runtime = await world.start();
    const lead = await open();
    const run = runtime.orchestration.createRun({ objective: 'Two at once', coordinatorSessionId: lead.id });
    const first = value(runtime.orchestrator.startTask(run, { title: 'Build it', spec: 'Build', role: 'build', agent: 'Coder' }));
    await waitFor('the first builder to be at work', () => runtime.orchestration.getDispatch(first.dispatchId)?.state === 'ready');
    const second = value(runtime.orchestrator.startTask(runtime.orchestration.getRun(run.id) as typeof run, { title: 'Build it too', spec: 'Build', role: 'build', agent: 'Coder' }));
    const review = value(runtime.orchestrator.startTask(runtime.orchestration.getRun(run.id) as typeof run, { title: 'Review it', spec: 'Read it', role: 'review', agent: 'Critic' }));
    const ended = await second.ended;
    assert.deepEqual([ended.kind, ended.kind === 'ended' && ended.reason, runtime.orchestration.getDispatch(second.dispatchId)?.lastError], ['ended', 'copy_in_use', 'copy_in_use']);
    assert.equal((await review.ended).kind, 'reported');
    assert.equal((await first.ended).kind, 'reported');
  });
});
