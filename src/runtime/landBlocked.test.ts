import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Outcome } from './store/StoreCore';
import { TestWorld } from './testing/harness';

suite('Runtime: landing a job', function () {
  this.timeout(30000);
  let world: TestWorld;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  setup(() => {
    world = new TestWorld();
  });
  teardown(() => world.dispose());

  test('a job whose slice the pipeline does not own is blocked, with why', async () => {
    const runtime = world.open();
    const repo = path.join(world.dir, 'repo');
    fs.mkdirSync(repo);
    const runGit = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    runGit('init', '-q');
    runGit('config', 'user.email', 't@localhost');
    runGit('config', 'user.name', 'T');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'a\n');
    runGit('add', 'a.txt');
    runGit('commit', '-q', '-m', 'init');
    const copy = value(await runtime.worktrees!.create({ folder: repo, label: 'job' }));
    const lead = runtime.journal.createSession({ agentName: 'Lead', runnerKind: 'fake' });
    const run = runtime.orchestration.createRun({ objective: 'a job', coordinatorSessionId: lead.id, worktreeId: copy.id });
    const result = await runtime.land(run.id);
    assert.equal(result.state, 'blocked');
    assert.equal(result.text, 'Only work built through the pipeline is merged, and this job is not one of its slices.');
  });
});
