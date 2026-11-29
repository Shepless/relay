import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import type { Session } from '../../shared/contracts/journal';
import { needKindOf, needsOf } from '../../shared/needs';
import type { Plan } from '../../shared/contracts/plan';
import type { CommandRunner } from '../commands/CommandRunner';
import type { Runtime } from '../Runtime';
import type { Outcome, StoreCore } from '../store/StoreCore';
import { TestWorld } from '../testing/harness';
import { minutesOf, slowestOf } from './FullRuns';
import { resolveFullCheck } from './projectCheck';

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
const MIN = 60_000;

/** Stage 4, D.6 and D.8: the full test run against its budget, and a project with no tests. */
suite('The full test run and its budget; a project with no tests', function () {
  this.timeout(60000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  const value = <T>(outcome: Outcome<T>): T => {
    assert.equal(outcome.ok, true, outcome.ok ? '' : outcome.detail);
    return (outcome as { ok: true; value: T }).value;
  };
  /** The full run takes `minutes` of the world's clock; it waits for `hold` when given (a slice must never wait for it). */
  const runner = (minutes: number, hold?: Promise<void>): CommandRunner & { full: number } => {
    const self = {
      full: 0,
      async run(input: { command: string }) {
        if (input.command === 'npm run test:all') {
          self.full += 1;
          await hold;
          world.time += minutes * MIN;
          return { code: 0, timedOut: false, tail: '  ✔ saves a note (12ms)\n  ✔ loads a broken file (840ms)\n  ✔ draws the list (95ms)\n  42 passing (1m)\n' };
        }
        return { code: 0, timedOut: false, tail: '  4 passing\n' };
      },
    };
    return self;
  };

  setup(() => {
    world = new TestWorld();
    world.permissions = 'auto';
    fs.mkdirSync(path.join(world.dir, 'ws', '.relay'), { recursive: true });
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    execFileSync('git', ['init', '-q', '-b', 'main'], { cwd: repo });
    execFileSync('git', ['config', 'user.email', 'test@localhost'], { cwd: repo });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repo });
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\nfull-check-command: npm run test:all\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    execFileSync('git', ['add', '-A'], { cwd: repo });
    execFileSync('git', ['commit', '-q', '-m', 'start'], { cwd: repo });
    world.agents.Coder.onDispatch = [{ write: { path: 'a.txt', text: 'built by $dispatch\n' } }, report({ files: ['a.txt'] })];
    world.agents.Critic.onDispatch = [report({ verdict: 'approved' })];
  });
  teardown(() => world.shutdown());

  test('the full run command is the project\'s own, found as the check command is; a runner\'s slowest tests are read', () => {
    assert.deepEqual(resolveFullCheck(repo), { command: 'npm run test:all', source: 'rules', label: 'npm run test:all' });
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: ./run-checks\n');
    assert.equal(resolveFullCheck(repo).command, './run-checks');
    assert.deepEqual(slowestOf('  ✔ a (3ms)\n  ✔ b (1200ms)\nok 3 - c (40ms)\n', 2), [{ name: 'b', ms: 1200 }, { name: 'c', ms: 40 }]);
    assert.deepEqual([minutesOf(100_000), minutesOf(45_000), minutesOf(180_000)], ['1 min 40 s', '45 s', '3 min']);
  });

  test('the full run is timed when the project is idle, at most once a day and again once a milestone is done, and recorded', async () => {
    const commands = (world.commands = runner(1.5));
    runtime = await world.start();
    const lead: Session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    // A slice being built: the full run waits
    world.agents.Coder.onDispatch = [{ wait: 60_000 }];
    const { runId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: '.relay/milestones/v1/parser.md' })) as { runId: string };
    await waitFor('the slice to be building', () => runtime.sliceRecords.get(repo, '.relay/milestones/v1/parser.md')?.state === 'building');
    assert.equal(await runtime.fullRuns.consider(repo), undefined);
    assert.equal(commands.full, 0);
    await runtime.orchestrator.stopRun(runId);
    runtime.sliceRecords.sync();
    await waitFor('nothing building', () => runtime.sliceRecords.get(repo, '.relay/milestones/v1/parser.md')?.state !== 'building');

    // Idle: timed, and recorded with its counts and its slowest tests
    const run = await runtime.fullRuns.consider(repo);
    assert.deepEqual([run?.command, run && (run.endedAt as number) - run.startedAt, run?.passed, run?.slowest[0]], ['npm run test:all', 1.5 * MIN, 42, { name: 'loads a broken file', ms: 840 }]);
    const standing = value((await runtime.request('tests.standing', { project: repo })) as Outcome<{ last: { id: string } | null; budgetMinutes: number; command: string | null; over: boolean }>);
    assert.deepEqual([standing.last?.id, standing.budgetMinutes, standing.command, standing.over], [run?.id, 3, 'npm run test:all', false]);
    // Not again the same day; again a day later, or once a milestone is done
    assert.equal(await runtime.fullRuns.consider(repo), undefined);
    world.time += 24 * 60 * MIN;
    assert.ok(await runtime.fullRuns.consider(repo));
    (runtime as unknown as { core: StoreCore }).core.run("INSERT INTO milestones (id, project, key, title, branch, state, created_at, updated_at) VALUES ('m1', ?, 'v1', 'v1', '', 'done', ?, ?)", repo, world.time + 1, world.time + 1);
    world.time += 2;
    assert.ok(await runtime.fullRuns.consider(repo));
    assert.equal(commands.full, 3);
  });

  test('over budget: exactly one Side Request, "Bring the test run back under 3 minutes", with the two checks; a slice never waits for a full run', async () => {
    let release: () => void = () => undefined;
    const held = new Promise<void>((resolve) => (release = resolve));
    world.commands = runner(4, held);
    runtime = await world.start();
    const filed: { title: string; plan: string }[] = [];
    runtime.fullRuns.fileRequest = async (_project, slice) => (filed.push(slice), { specPath: '.relay/milestones/side-requests/01-test-run.md' });
    const timing = runtime.fullRuns.run(repo);
    // While the full run goes on, a slice is built, tested and checked to the end: nothing waits for it
    const lead: Session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const { loopId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }] })) as { loopId: string };
    await waitFor('the slice approved', () => runtime.orchestration.getLoop(loopId)?.state === 'approved');
    assert.equal(filed.length, 0);
    release();
    await timing;
    assert.deepEqual(filed.map((slice) => slice.title), ['Bring the test run back under 3 minutes']);
    assert.match(filed[0].plan, /## Acceptance\n\n- \[ \] The full test run \(`npm run test:all`\) takes at most 3 minutes \(proof: by hand \| id: within-budget\)\n- \[ \] Every check that was proven by a test is still proven by one \(proof: tests \| id: still-proven\)/);
    assert.match(filed[0].plan, /Speed up the slowest tests: loads a broken file \(1 s\)/);
    assert.equal(value((await runtime.request('tests.standing', { project: repo })) as Outcome<{ over: boolean }>).over, true);
    // Over again while that request is still to be built: nothing more is filed
    await runtime.fullRuns.run(repo);
    assert.equal(filed.length, 1);
  });

  test('a project with no tests: the one-time offer to set them up is a need of its own (a suggestion); its slices are not proven by tests, and checked at least as normal', async () => {
    fs.writeFileSync(path.join(repo, '.relay', 'rules.md'), '# Rules\n\ncheck-command: none\n');
    runtime = await world.start();
    const lead: Session = value(await runtime.sessions.open({ agentName: 'Lead', runnerKind: 'generic', cwd: repo }));
    const spec = '.relay/milestones/v1/parser.md';
    const { loopId } = value(runtime.reviewLoop.start(lead.id, { title: 'Add the parser', spec: 'Write a.txt', builder: 'Coder', reviewers: [{ agent: 'Critic' }], specPath: spec })) as { loopId: string };
    await waitFor('the loop', () => runtime.orchestration.getLoop(loopId)?.state !== 'running');
    // (one file, one line, but with no tests to prove it: a normal check, never the quick one)
    assert.equal(runtime.orchestration.getLoop(loopId)?.config.tier, 'normal');
    await waitFor('its record', () => runtime.sliceRecords.view(runtime.sliceRecords.get(repo, spec) as never).notProven === true);
    // The offer, as the one list of needs has it: once, as a suggestion (the plan kind)
    const plan = { milestones: [], offerTests: true } as unknown as Plan;
    const needs = needsOf(plan, undefined);
    assert.deepEqual(needs.map((need) => [need.key, need.about, need.why, needKindOf(need)]), [['project:set_up_tests', 'project', 'set_up_tests', 'plan']]);
    assert.deepEqual(needsOf({ ...plan, offerTests: false }, undefined), []);
  });
});
