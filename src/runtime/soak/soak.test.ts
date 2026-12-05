// test-seconds: 7
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { verdictOf, waitFor } from '../core/pipelineFixture';
import { heldOf, stateOf } from '../core/sliceLog';
import type { Runtime } from '../Runtime';
import { ScriptedCommands, TestWorld } from '../testing/harness';

/**
 * A soak: builds started a few at a time, each cut off by the window closing at an awkward moment,
 * picked up again at the next start, round after round. At the end every build has ended exactly
 * once, approved, with one report; nothing is left running or waiting; nobody was told twice or told
 * of a stop that did not happen; and every build's work is added to the project.
 *
 * Short by default (it runs with every check). `npm run test:soak` runs it long.
 */
const ROUNDS = Math.max(1, Number(process.env.RELAY_SOAK_ROUNDS ?? 2));
const PER_ROUND = 3;

suite('Soak', function () {
  this.timeout(60_000 + ROUNDS * 30_000);
  let world: TestWorld;
  let runtime: Runtime | undefined;
  teardown(async () => {
    await runtime?.shutdown();
    world.shutdown();
  });

  test(`${ROUNDS * PER_ROUND} builds, cut off by the window closing at odd moments and carried on, each end once and are all added to the project`, async () => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    world.continueAfterRestart = true;
    world.commands = new ScriptedCommands([{ code: 0, tail: '  3 passing\n' }]);
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    const repo = fs.realpathSync(path.join(world.dir, 'ws'));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, encoding: 'utf8' });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'test@localhost');
    git('config', 'user.name', 'Test');
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), 'check-command: ./run-checks\n');
    fs.writeFileSync(path.join(repo, 'README.md'), 'soak\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
    // Each build writes a file of its own (named after its task), taking a moment, so a close can land mid-build.
    // ("$task-built": the stand-in agent would read "$task.txt" as a saved value named "task.txt")
    const report = { relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', doesNow: 'Its file is in the project.' } } };
    world.agents.Coder.onDispatch = [{ say: 'on it' }, { wait: 120 }, { write: { path: 'out/$task-built.txt', text: 'built\n' } }, report];
    world.agents.Coder.onMail = [{ write: { path: 'out/$task-built.txt', text: 'built after a restart\n' } }, report];
    world.agents.Critic.onDispatch = [{ wait: 40 }, verdictOf('approve')];
    world.agents.Critic.onMail = [verdictOf('approve')];

    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    assert.equal(runtime.newCore.baselineOf(repo)?.state, 'passed');
    const jobs: { specPath: string; runId: string; title: string }[] = [];
    // Where in a build the window closes, round by round: early, mid-build, during review, after
    const cuts = [30, 160, 260, 600, 90, 210];
    for (let round = 0; round < ROUNDS; round++) {
      for (let index = 0; index < PER_ROUND; index++) {
        const title = `job-${round + 1}-${index + 1}`;
        const specPath = `.relay/milestones/m1/${title}.md`;
        const started: { ok: boolean } = await runtime.request('slice.start', { specPath, cwd: repo, agentName: 'Lead' });
        assert.equal(started.ok, true, JSON.stringify(started));
        jobs.push({ runId: (started as { ok: true; value: { runId: string } }).value.runId, specPath, title });
      }
      await new Promise((resolve) => setTimeout(resolve, cuts[round % cuts.length]));
      await runtime.shutdown();
      runtime = await world.start();
    }
    const live = runtime;
    const events = (job: { specPath: string }) => ((slice) => (slice ? live.pipeline.log.of(slice.id) : []))(live.sliceRecords.get(repo, job.specPath));
    const ended = (job: { specPath: string }) => stateOf(events(job)) === 'merged' || heldOf(events(job))?.kind === 'owner';
    await waitFor('every build to end', () => jobs.every(ended), 20_000 + ROUNDS * 10_000);
    await live.newCore.settled();
    await live.orchestrator.quiet();

    if (process.env.RELAY_SOAK_DIAG) {
      console.log('DIAG', JSON.stringify(jobs.filter((job) => stateOf(events(job)) !== 'merged').map((job) => [job.title, stateOf(events(job)), heldOf(events(job)), events(job).map((event) => event.kind), live.orchestration.listRunDispatches(job.runId).map((d) => [d.agentName, d.attempt, d.state, d.lastError, d.sessionId])])));
    }
    // Every build ended once, approved, with a report: merged once, its check approved, what it does now recorded
    assert.deepEqual(jobs.map((job) => [job.title, stateOf(events(job))]), jobs.map((job) => [job.title, 'merged']));
    for (const job of jobs) {
      const log = events(job);
      assert.equal(log.filter((event) => event.kind === 'state' && event.data.to === 'merged').length, 1, `${job.title} ended once`);
      assert.equal(log.some((event) => event.kind === 'approved'), true, `${job.title} was approved`);
      assert.equal(live.sliceRecords.get(repo, job.specPath)?.doesNow, 'Its file is in the project.', `${job.title} has its report`);
      // No go at a task is left running or lost track of, and no attempt was recorded twice
      const runs = new Set([job.runId, live.sliceRecords.get(repo, job.specPath)?.runId as string]);
      const dispatches = [...runs].flatMap((runId) => live.orchestration.listRunDispatches(runId));
      assert.deepEqual(dispatches.filter((dispatch) => ['starting', 'ready', 'start_unknown', 'stop_unknown'].includes(dispatch.state)).map((dispatch) => dispatch.state), [], `${job.title}: nothing left running`);
      const reviewed = log.filter((event) => event.kind === 'verdict').map((event) => `${event.data.round}/${event.data.key}`);
      assert.equal(new Set(reviewed).size, reviewed.length, `${job.title}: no verdict recorded twice`);
    }
    // The agent in charge was never told of a stop or a failure that did not happen, and the owner was asked nothing
    for (const job of jobs) {
      const lead = live.orchestration.getRun(job.runId)?.coordinatorSessionId as string;
      const subjects = live.orchestration.inbox(lead).map((message) => message.subject);
      assert.deepEqual(subjects.filter((subject) => /stopped by the user|failed|cut off/i.test(subject)), [], `${job.title}: told of nothing that did not happen`);
      assert.equal(events(job).some((event) => event.kind === 'held'), false, `${job.title}: never held`);
    }
    assert.deepEqual(live.journal.listSessions().flatMap((session) => live.journal.listItems(session.id)).filter((item) => item.kind === 'question' && item.payload.state === 'open'), []);
    // No agent is left "working"
    assert.deepEqual(live.journal.listSessions().filter((session) => session.state === 'working' || session.state === 'starting').map((session) => session.agentName), []);

    // Every build's work is added to the project, one after another
    for (const job of jobs) {
      const slice = live.sliceRecords.get(repo, job.specPath);
      assert.equal(slice?.state, 'done', `${job.title}: ${slice?.state}`);
      assert.ok(slice?.mergeCommit, `${job.title}: merged as a commit`);
    }
    const files = fs.readdirSync(path.join(repo, 'out'));
    assert.equal(files.length >= jobs.length, true, `every build's file is in the project (${files.length} of at least ${jobs.length})`);
    assert.equal(git('status', '--porcelain', '--', 'out', 'README.md').trim(), '');
  });
});
