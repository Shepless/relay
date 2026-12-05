// test-seconds: 5
import * as assert from 'node:assert/strict';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { pipelineWorld, SPEC, steps } from '../core/pipelineFixture';

const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });

/** Stage 5, delivered and in progress (docs/plans/relay-app.md, Part E): a done slice as the owner is shown it. */
suite('Delivered: a done slice, what it does now, its proof, and whether it was opened', function () {
  this.timeout(60000);
  const w = pipelineWorld();
  const { git, record, build, merged, startOn } = w;
  const spec = SPEC;

  setup(() => {
    w.tests.results = [{ code: 0, tail: '  4 passing\n' }];
    w.world.agents.Coder.onDispatch = steps({ write: { path: 'a.txt', text: 'built\n' } }, report({ files: ['a.txt'], doesNow: 'a.txt says it was built.' }));
  });

  test('the builder\'s sentence is kept on the slice; its proof is one line; its dot clears once it is opened, for good', async () => {
    await startOn();
    await build();
    await merged();
    const { runtime, repo } = w;
    const runId = runtime.sliceRecords.get(repo, spec)?.runId as string;
    // (the builder was asked for it)
    assert.match(runtime.orchestration.listTasks(runId)[0].spec, /give doesNow: one plain sentence for the owner on what the project does now/);
    assert.equal(runtime.sliceRecords.get(repo, spec)?.doesNow, 'a.txt says it was built.');
    const shown = () => runtime.delivered(repo, spec, { met: 1, total: 1 }, { run: null, backups: [] });
    assert.deepEqual(shown(), { doesNow: 'a.txt says it was built.', proof: `tests passed (4) · Small check: Critic approved · merged as ${(runtime.sliceRecords.get(repo, spec)?.mergeCommit as string).slice(0, 7)}`, where: 'In your project', seen: false, restore: null });
    // (while the product runs from the project, it is live in it)
    assert.equal(runtime.delivered(repo, spec, { met: 1, total: 1 }, { run: { target: 'main', state: 'running', url: null, reason: null, copied: false, startedAt: 1 }, backups: [] })?.where, 'Live in your running product');
    assert.equal(runtime.sliceRecords.seen(repo, spec), true);
    assert.equal(shown()?.seen, true);
    const at = runtime.sliceRecords.seenAt(runtime.sliceRecords.get(repo, spec)?.id as string);
    runtime.sliceRecords.seen(repo, spec);
    assert.equal(runtime.sliceRecords.seenAt(runtime.sliceRecords.get(repo, spec)?.id as string), at, 'the first opening is kept');
    // (a slice that is not done has no card and is never "seen")
    assert.equal(runtime.delivered(repo, '.relay/milestones/m1/other.md', { met: 0, total: 0 }, { run: null, backups: [] }), null);
    assert.equal(runtime.sliceRecords.seen(repo, '.relay/milestones/m1/other.md'), false);
  });

  test('Revert: a new slice whose copy has the merge reverted in it; added like any slice, the original stays in history; the data backup from before it is offered', async () => {
    const revert = '.relay/milestones/m1/02-revert-parser.md';
    w.world.slicePlan = (_cwd, specPath) => ({ lanes: [], reviewers: ['Critic'], ...(specPath === revert ? { reverts: spec } : {}) });
    await startOn();
    await build();
    await merged();
    const { runtime, repo } = w;
    const first = { runId: record()?.runId as string };
    const merge = runtime.sliceRecords.get(repo, spec)?.mergeCommit as string;
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'built\n');
    // (the data question is asked only when Relay backed the owner's data up as it added this slice)
    const title = runtime.orchestration.getRun(first.runId)?.objective.split('\n')[0] as string;
    const mergedAt = runtime.sliceRecords.get(repo, spec)?.mergedAt as number;
    runtime.pipeline.backedUp(first.runId, { id: 'before-it', at: mergedAt - 5 });
    const backups = [{ id: 'later', at: mergedAt + 5, why: 'Backed up when you asked', bytes: 1 }, { id: 'before-it', at: mergedAt - 5, why: `before "${title}" reaches the product`, bytes: 1 }];
    assert.deepEqual(runtime.delivered(repo, spec, { met: 0, total: 0 }, { run: null, backups })?.restore, { id: 'before-it', at: mergedAt - 5 });
    assert.equal(runtime.delivered(repo, spec, { met: 0, total: 0 }, { run: null, backups: [backups[0]] })?.restore, null);
    // The revert's builder changes nothing itself: Relay reverted the merge in its copy before it began
    w.world.agents.Coder.onDispatch = steps(report({ files: [], doesNow: 'a.txt is as it was.' }));
    await build(revert);
    await merged(revert);
    // (its check approved it: the pipeline's own word for what the old loop's 'approved' state said)
    assert.equal(w.events(revert).some((event) => event.kind === 'approved'), true);
    assert.equal(fs.readFileSync(path.join(repo, 'a.txt'), 'utf8'), 'original\n');
    // (history is never rewritten: the original merge is still there, under the revert)
    assert.match(git('rev-list', 'HEAD'), new RegExp(`^${merge}`, 'm'));
    assert.notEqual(git('rev-parse', 'HEAD').trim().slice(0, merge.length), merge);
    assert.equal(runtime.sliceRecords.get(repo, spec)?.state, 'done', 'the original stays done');
  });

  test('revertIn, in a scratch repository: a merge is reverted with -m 1, a plain commit as it is; nothing is committed, and the original stays in history', async () => {
    const { revertIn } = await import('../git/revert');
    const { git: runner } = await import('../git/Git');
    const { repo } = w;
    git('checkout', '-q', '-b', 'side');
    fs.writeFileSync(path.join(repo, 'c.txt'), 'side\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'side');
    git('checkout', '-q', 'main');
    git('merge', '-q', '--no-ff', '-m', 'merge side', 'side');
    const merge = git('rev-parse', 'HEAD').trim();
    assert.deepEqual(await revertIn(runner, repo, merge), { ok: true, clash: [] });
    assert.equal(fs.existsSync(path.join(repo, 'c.txt')), false);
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
