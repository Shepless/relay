import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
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

/** Stage 5, delivered and in progress (docs/plans/relay-app.md, Part E): a done slice as the owner is shown it. */
suite('Delivered: a done slice, what it does now, its proof, and whether it was opened', function () {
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
  const open = async (): Promise<Session> => value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));

  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    world.commands = new ScriptedCommands([{ code: 0, tail: '  4 passing\n' }]);
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built\n' } }, report({ files: ['a.txt'], doesNow: 'a.txt says it was built.' })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
  });
  teardown(() => world.shutdown());

  test('the builder\'s sentence is kept on the slice; its proof is one line; its dot clears once it is opened, for good', async () => {
    runtime = await world.start();
    const { loopId, runId } = value(runtime.reviewLoop.start((await open()).id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string; runId: string };
    await waitFor('the build to end', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    // (the builder was asked for it)
    assert.match(runtime.orchestration.listTasks(runId)[0].spec, /give doesNow \(required\): one plain sentence for the owner on what the project does now/);
    assert.equal(runtime.sliceRecords.get(repo, spec)?.doesNow, 'a.txt says it was built.');
    const shown = () => runtime.delivered(repo, spec, { met: 1, total: 1 }, { run: null, backups: [] });
    assert.deepEqual(shown(), { doesNow: 'a.txt says it was built.', proof: 'all 4 tests pass · 1 of 1 checks proven · checked by Critic, nothing to fix', where: 'In your project', seen: false, restore: null });
    // (while the product runs from the project, it is live in it)
    assert.equal(runtime.delivered(repo, spec, { met: 1, total: 1 }, { run: { target: 'main', state: 'running', url: null, reason: null, copied: false, startedAt: 1 }, backups: [] })?.where, 'Live in your running product');
    assert.equal(runtime.sliceRecords.seen(repo, spec), true);
    assert.equal(shown()?.seen, true);
    const at = runtime.sliceRecords.seenAt(runtime.sliceRecords.get(repo, spec)?.id as string);
    runtime.sliceRecords.seen(repo, spec);
    assert.equal(runtime.sliceRecords.seenAt(runtime.sliceRecords.get(repo, spec)?.id as string), at, 'the first opening is kept');
    // (a slice that is not done has no card and is never "seen")
    assert.equal(runtime.delivered(repo, '.relay/milestones/v1/other.md', { met: 0, total: 0 }, { run: null, backups: [] }), null);
    assert.equal(runtime.sliceRecords.seen(repo, '.relay/milestones/v1/other.md'), false);
  });
});
