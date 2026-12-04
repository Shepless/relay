// test-seconds: 7
import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import type { Runtime } from '../Runtime';
import type { Outcome } from '../store/StoreCore';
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

async function waitFor(what: string, check: () => boolean, ms: number): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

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
    const report = (extra: Record<string, unknown> = {}) => ({ relay: { tool: 'report_done', args: { taskId: '$task', dispatchId: '$dispatch', outcome: 'succeeded', summary: 'done', ...extra } } });
    world.agents.Coder.onDispatch = [{ say: 'on it' }, { wait: 120 }, { write: { path: 'out/$task-built.txt', text: 'built\n' } }, report()];
    world.agents.Coder.onMail = [{ write: { path: 'out/$task-built.txt', text: 'built after a restart\n' } }, report()];
    world.agents.Critic.onDispatch = [{ wait: 40 }, report({ verdict: 'approved' })];
    world.agents.Critic.onMail = [report({ verdict: 'approved' })];

    runtime = await world.start();
    const value = <T>(outcome: Outcome<T>): T => {
      assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
      return (outcome as { ok: true; value: T }).value;
    };
    const lead: Session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const jobs: { loopId: string; runId: string; title: string }[] = [];
    // Where in a build the window closes, round by round: early, mid-build, during review, after
    const cuts = [30, 160, 260, 600, 90, 210];
    for (let round = 0; round < ROUNDS; round++) {
      for (let index = 0; index < PER_ROUND; index++) {
        const title = `Job ${round + 1}.${index + 1}`;
        jobs.push({ ...(value(runtime.reviewLoop.start(lead.id, { title, spec: 'Write your file.', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string; runId: string }), title });
      }
      await new Promise((resolve) => setTimeout(resolve, cuts[round % cuts.length]));
      await runtime.shutdown();
      runtime = await world.start();
    }
    const live = runtime;
    await waitFor('every build to end', () => jobs.every((job) => live.orchestration.getLoop(job.loopId)?.state !== 'running'), 20_000 + ROUNDS * 10_000);
    await live.reviewLoop.quiet();
    await live.orchestrator.quiet();
    await live.sessions.settled(lead.id);

    if (process.env.RELAY_SOAK_DIAG) {
      console.log('DIAG', JSON.stringify(jobs.filter((job) => live.orchestration.getLoop(job.loopId)?.state !== 'approved').map((job) => [job.title, live.orchestration.getLoop(job.loopId)?.state, live.orchestration.getLoop(job.loopId)?.endedReason, live.orchestration.listRunDispatches(job.runId).map((d) => [d.agentName, d.attempt, d.state, d.lastError, d.sessionId]), live.orchestration.listReviews(job.runId).map((r) => [r.round, r.verdict, r.treeStamp.slice(0, 8), r.dispatchId]), live.orchestration.listChecks(job.runId).map((c) => [c.state, c.treeStamp.slice(0, 8)]), (live.orchestration.getLoop(job.loopId)?.config as { reviewers?: unknown }).reviewers])));
    }
    // Every build ended once, approved, with a report
    assert.deepEqual(jobs.map((job) => [job.title, live.orchestration.getLoop(job.loopId)?.state]), jobs.map((job) => [job.title, 'approved']));
    for (const job of jobs) {
      assert.ok(fs.existsSync(live.orchestration.getLoop(job.loopId)?.receiptPath as string), `${job.title} has its report`);
      // No go at a task is left running or lost track of, and no attempt was recorded twice
      const dispatches = live.orchestration.listRunDispatches(job.runId);
      assert.deepEqual(dispatches.filter((dispatch) => ['starting', 'ready', 'start_unknown', 'stop_unknown'].includes(dispatch.state)).map((dispatch) => dispatch.state), [], `${job.title}: nothing left running`);
      const reviewed = live.orchestration.listReviews(job.runId).map((review) => review.dispatchId);
      assert.equal(new Set(reviewed).size, reviewed.length, `${job.title}: no verdict recorded twice`);
    }
    // The agent in charge heard of each build once, and never of a stop or a failure that did not happen
    const subjects = live.orchestration.inbox(lead.id).map((message) => message.subject);
    for (const job of jobs) {
      assert.equal(subjects.filter((subject) => subject === `Review loop approved: ${job.title}`).length, 1, `${job.title}: told once`);
    }
    assert.deepEqual(subjects.filter((subject) => /stopped by the user|failed|cut off/i.test(subject)), []);
    // No agent is left "working"
    assert.deepEqual(live.journal.listSessions().filter((session) => session.state === 'working' || session.state === 'starting').map((session) => session.agentName), []);

    // Every build's work is added to the project, one after another
    for (const job of jobs) {
      const landed = value(await live.request('run.land', { runId: job.runId }) as Outcome<{ state: string; text: string }>);
      assert.equal(landed.state, 'added', `${job.title}: ${landed.text}`);
    }
    const files = fs.readdirSync(path.join(repo, 'out'));
    assert.equal(files.length >= jobs.length, true, `every build's file is in the project (${files.length} of at least ${jobs.length})`);
    assert.equal(git('status', '--porcelain', '--', 'out', 'README.md').trim(), '');
  });
});
