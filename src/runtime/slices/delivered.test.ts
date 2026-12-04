// test-seconds: 5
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
    assert.deepEqual(shown(), { doesNow: 'a.txt says it was built.', proof: 'all 4 tests pass · 1 of 1 check proven · checked by Critic, nothing to fix', where: 'In your project', seen: false, restore: null });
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

  test('Revert: a new slice whose copy has the merge reverted in it; added like any slice, the original stays in history; the data backup from before it is offered', async () => {
    const revert = '.relay/milestones/v1/revert-parser.md';
    world.slicePlan = (_cwd, specPath) => ({ lanes: [], reviewers: ['Critic'], ...(specPath === revert ? { reverts: spec } : {}) });
    runtime = await world.start();
    const lead = await open();
    const first = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string; runId: string };
    await waitFor('the slice to be merged', () => runtime.sliceRecords.get(repo, spec)?.state === 'done');
    const merged = runtime.sliceRecords.get(repo, spec)?.mergeCommit as string;
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'built\n');
    // (the data question is asked only when Relay backed the owner's data up as it added this slice)
    const title = runtime.orchestration.getRun(first.runId)?.objective.split('\n')[0] as string;
    const mergedAt = runtime.sliceRecords.get(repo, spec)?.mergedAt as number;
    const backups = [{ id: 'later', at: mergedAt + 5, why: 'Backed up when you asked', bytes: 1 }, { id: 'before-it', at: mergedAt - 5, why: `before "${title}" reaches the product`, bytes: 1 }];
    assert.deepEqual(runtime.delivered(repo, spec, { met: 0, total: 0 }, { run: null, backups })?.restore, { id: 'before-it', at: mergedAt - 5 });
    assert.equal(runtime.delivered(repo, spec, { met: 0, total: 0 }, { run: null, backups: [backups[0]] })?.restore, null);
    // The revert's builder changes nothing itself: Relay reverted the merge in its copy before it began
    world.agents.Coder.onDispatch = [report({ files: [], doesNow: 'a.txt is as it was.' })];
    const second = value(runtime.reviewLoop.start((await open()).id, { title: 'Revert Add the parser', spec: 'Revert it', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: revert })) as { loopId: string };
    await waitFor('the revert to be merged', () => runtime.sliceRecords.get(repo, revert)?.state === 'done', 30000);
    assert.equal(runtime.orchestration.getLoop(second.loopId)?.state, 'approved');
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
    // (history is never rewritten: the original merge is still there, under the revert)
    assert.match(git('rev-list', 'HEAD'), new RegExp(`^${merged}`, 'm'));
    assert.notEqual(git('rev-parse', 'HEAD').trim().slice(0, merged.length), merged);
    assert.equal(runtime.sliceRecords.get(repo, spec)?.state, 'done', 'the original stays done');
  });

  test('revertIn, in a scratch repository: a merge is reverted with -m 1, a plain commit as it is; nothing is committed, and the original stays in history', async () => {
    const { revertIn } = await import('../git/revert');
    const { git: runner } = await import('../git/Git');
    git('checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(repo, 'b.txt'), 'side\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'side');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const merge = git('rev-parse', 'HEAD').trim();
    assert.deepEqual(await revertIn(runner, repo, merge), { ok: true, clash: [] });
    assert.equal(fs.existsSync(path.join(repo, 'b.txt')), false);
    assert.equal(git('rev-parse', 'HEAD').trim(), merge, 'nothing committed: the slice commits it');
    git('commit', '-q', '-m', 'revert it');
    assert.match(git('rev-list', 'HEAD'), new RegExp(`^${merge}$`, 'm'));
    // A plain commit, and one that is not there
    fs.writeFileSync(path.join(repo, 'a.txt'), 'changed\n');
    git('commit', '-q', '-am', 'plain');
    assert.deepEqual(await revertIn(runner, repo, git('rev-parse', 'HEAD').trim()), { ok: true, clash: [] });
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
    assert.equal((await revertIn(runner, repo, 'deadbeef')).ok, false);
  });
});
