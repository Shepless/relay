import * as assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { failureReport, testFailures } from '../checks/failures';
import { parseTestCounts } from '../checks/projectCheck';
import type { CommandRunner } from '../commands/CommandRunner';
import { useRecordsRoot } from '../records';
import type { Runtime } from '../Runtime';
import { TestWorld } from '../testing/harness';
import { heldOf, stateOf, type LogEvent } from './sliceLog';

async function waitFor(what: string, check: () => boolean, ms = 30000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!check()) {
    if (Date.now() > deadline) {
      assert.fail(`timed out waiting for ${what}`);
    }
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
}

/** tiktok's `make test`, 2026-11-30: the backend's tests (one fails), then the frontend's, then a build, then make's own line. */
const PYTEST_FAILURE = [
  '============================= test session starts ==============================',
  'collected 206 items',
  '',
  'tests/unit/test_error_contract_wiring.py ......F.....',
  '',
  '=================================== FAILURES ===================================',
  '________________________ test_paused_collection_is_503 _________________________',
  '',
  '    def test_paused_collection_is_503(client):',
  '>       assert client.get("/sync").status_code == 503',
  'E       assert 500 == 503',
  '',
  'tests/unit/test_error_contract_wiring.py:41: AssertionError',
  '=========================== short test summary info ============================',
  'FAILED tests/unit/test_error_contract_wiring.py::test_paused_collection_is_503 - assert 500 == 503',
  '======================== 1 failed, 205 passed in 12.31s ========================',
].join('\n');
const BUILD_NOISE = Array.from({ length: 1500 }, (_, n) => `#${n} [internal] load metadata for docker.io/library/node:22 ✓ src/components/Thing${n}.vue 12ms`).join('\n');
const TIKTOK = `${PYTEST_FAILURE}\n${BUILD_NOISE}\nmake: *** [test] Error 1\n`;

suite('What failed in a test run is found in its whole output, not its end (tiktok, 2026-11-30)', () => {
  test('the common reporters: pytest, vitest and jest, mocha, node:test, TypeScript and make; the count and the names from one reading', () => {
    const found = testFailures(TIKTOK);
    assert.deepEqual(found.names, ['tests/unit/test_error_contract_wiring.py::test_paused_collection_is_503']);
    assert.equal(found.target, 'test');
    assert.deepEqual([found.passed, found.failed], [205, 1]);
    assert.match(found.blocks[0], /assert 500 == 503/);
    assert.deepEqual(parseTestCounts(TIKTOK), { passCount: 205, failCount: 1 }, 'the counts the check keeps come from the same reading');
    assert.deepEqual(testFailures(' FAIL  src/auth.test.ts > session > expires\n × clears state on expiry 12ms\n Tests  1 failed | 34 passed').names, ['src/auth.test.ts > session > expires', 'clears state on expiry']);
    assert.deepEqual(testFailures('  3 passing\n  1 failing\n\n  1) Parser\n       reads a file:\n     AssertionError: expected 1 to equal 2\n').names, ['Parser reads a file']);
    assert.deepEqual(testFailures('ok 1 - adds\nnot ok 2 - subtracts\n# pass 1\n# fail 1').names, ['subtracts']);
    assert.deepEqual(testFailures("src/a.ts(3,5): error TS2322: Type 'string' is not assignable to type 'number'.").names, ["src/a.ts(3,5) TS2322: Type 'string' is not assignable to type 'number'."]);
    assert.deepEqual(testFailures('12 passing').failed, 0);
  });

  test('what a builder is given: the failing test and where it failed, the start and end of the output, and the file with all of it', () => {
    const report = failureReport(TIKTOK, '/relay/projects/x/test-output/c1.log');
    assert.match(report, /^What failed \(1\):\n- tests\/unit\/test_error_contract_wiring\.py::test_paused_collection_is_503/);
    assert.match(report, /assert 500 == 503/);
    assert.match(report, /make stopped at its target `test`/);
    assert.match(report, /The whole output is in \/relay\/projects\/x\/test-output\/c1\.log/);
    assert.ok(report.length < 7000);
  });
});

/** The project's commands, scripted: each test run takes the next output (the last one repeats), written whole to its file as a real run is. */
class Outputs implements CommandRunner {
  outputs: { code: number; text: string }[] = [{ code: 0, text: '1 passed' }];
  runs = 0;
  async run(input: { saveTo?: string }) {
    this.runs++;
    const result = this.outputs.length > 1 ? (this.outputs.shift() as { code: number; text: string }) : this.outputs[0];
    if (input.saveTo) {
      fs.mkdirSync(path.dirname(input.saveTo), { recursive: true });
      fs.writeFileSync(input.saveTo, result.text);
    }
    return { code: result.code, timedOut: false, tail: result.text.slice(-8000) };
  }
}

suite('A failing test the builder cannot find: run once more on the same files (a flaky one carries on), then named to it, then the owner is asked', function () {
  this.timeout(120000);
  let world: TestWorld;
  let runtime: Runtime;
  let repo: string;
  setup(() => {
    world = new TestWorld();
    world.ticking = true;
    world.permissions = 'auto';
    world.autoMerge = true;
    fs.mkdirSync(path.join(world.dir, 'ws'));
    repo = fs.realpathSync(path.join(world.dir, 'ws'));
    useRecordsRoot((project) => (project === repo ? path.join(fs.realpathSync(world.dir), 'records') : path.join(project, '.relay')));
    const git = (...args: string[]) => execFileSync('git', args, { cwd: repo, stdio: ['ignore', 'pipe', 'pipe'] });
    git('init', '-q', '-b', 'main');
    git('config', 'user.email', 'owner@example.test');
    git('config', 'user.name', 'Owner');
    fs.writeFileSync(path.join(repo, 'Makefile'), 'test:\n\tpytest\n');
    fs.writeFileSync(path.join(repo, 'a.txt'), 'original\n');
    git('add', '-A');
    git('commit', '-q', '-m', 'start');
  });
  teardown(async () => {
    await runtime?.newCore.settled().catch(() => undefined);
    await world.shutdown();
    useRecordsRoot((project) => path.join(project, '.relay'));
  });

  /** Starts the slice on a project whose baseline passes, with the builder scripted: it builds, then changes nothing when asked to fix. */
  async function build(outputs: Outputs) {
    world.commands = outputs;
    world.agents.Coder.onDispatch = [
      { write: { path: 'a.txt', text: 'built\n' }, unless: 'tests failed|You changed nothing|what it does now' },
      { say: 'I looked and could not find what fails.', only: 'tests failed|You changed nothing' },
    ];
    runtime = await world.start();
    await runtime.newCore.set(repo, true);
    await runtime.newCore.settled();
    const runsAfterBaseline = outputs.runs;
    const spec = '.relay/milestones/m1/01-parser.md';
    assert.equal((await runtime.request('slice.start', { specPath: spec, cwd: repo, agentName: 'Lead' })).ok, true);
    const events = () => ((record) => (record ? runtime.pipeline.log.of(record.id) : []))(runtime.sliceRecords.get(repo, spec));
    return { events, runs: () => outputs.runs - runsAfterBaseline };
  }

  test('a real failure: the brief names the failing test though build output came after it; changing nothing, the tests run once more on the same files and fail again; given the tests by name it changes nothing again, and the owner is asked with the test\'s name', async () => {
    const outputs = new Outputs();
    // (the baseline passes; the build's tests fail with the failure early and a build's output after it, every time)
    outputs.outputs = [{ code: 0, text: '206 passed' }, { code: 2, text: TIKTOK }];
    const { events } = await build(outputs);
    await waitFor('the slice to be held for the owner', () => heldOf(events())?.kind === 'owner', 60000);
    // The failing test is named in what the builder was given, and in the test's own event
    const test = events().find((event): event is LogEvent<'test'> => event.kind === 'test' && event.data.exit !== 0);
    assert.deepEqual(test?.data.failures, ['tests/unit/test_error_contract_wiring.py::test_paused_collection_is_503']);
    assert.deepEqual([test?.data.passed, test?.data.failed], [205, 1]);
    assert.ok(test?.data.output && fs.readFileSync(test.data.output, 'utf8') === TIKTOK, 'the whole output is kept in a file');
    // (then Lead re-plans it by itself, once, and it is built again from the new plan: what happens up to that is counted exactly)
    const replanAt = events().find((event) => event.kind === 'replan')?.seq ?? Infinity;
    const upTo = events().filter((event) => event.seq < replanAt);
    const fixes = upTo.filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build' && event.data.reason === 'tests');
    assert.equal(fixes.length, 2);
    assert.match(fixes[0].data.brief ?? '', /test_error_contract_wiring\.py::test_paused_collection_is_503/);
    assert.match(fixes[0].data.brief ?? '', /assert 500 == 503/);
    assert.match(fixes[1].data.brief ?? '', /^You changed nothing, so Relay ran the tests again on the same files, and they failed the same way: it is not a flaky test\. What fails: tests\/unit\/test_error_contract_wiring\.py::test_paused_collection_is_503\./);
    // Run once more on the same files, and only once: the build's run, then the one rerun (not a try of the builder's)
    assert.equal(upTo.filter((event) => event.kind === 'test').length, 2);
    const tests = upTo.filter((event): event is LogEvent<'test'> => event.kind === 'test');
    assert.deepEqual(tests.map((one) => [one.data.exit, one.data.rerun ?? false]), [[2, false], [2, true]]);
    assert.equal(tests[0].data.stamp, tests[1].data.stamp, 'on the same files');
    assert.ok(!events().some((event) => event.kind === 'note' && /flaky/.test(event.data.text)));
    // Lead is asked to re-plan it by itself, once: the owner is not asked for that, and not again after it
    const replans = events().filter((event): event is LogEvent<'replan'> => event.kind === 'replan');
    assert.deepEqual(replans.map((event) => [event.data.step, event.data.by]), [['asked', 'relay'], ['done', 'relay']]);
    assert.equal(replans[0].data.why, 'its tests still fail and its builder could not find why');
    // The owner is asked after that, in plain words, with the test's name and the two named answers
    const held = heldOf(events());
    assert.match(held?.text ?? '', /the test "tests\/unit\/test_error_contract_wiring\.py::test_paused_collection_is_503" still fails on it, and Coder could not find why/);
    assert.equal(held?.again, 'replan');
    const asked = runtime.journal.listSessions().flatMap((session) => runtime.journal.openQuestions(session.id));
    assert.equal(asked.length, 1);
    assert.deepEqual((asked[0].payload.options as { label: string }[]).map((option) => option.label), ['Let Lead look at it', 'Stop this slice']);
  });

  test('a flaky failure: the builder changes nothing, the tests run once more on the same files and pass; the slice carries on, and a note in its list names the flaky test', async () => {
    const outputs = new Outputs();
    // (the baseline passes; the build's tests fail once, then pass on the same files)
    outputs.outputs = [{ code: 0, text: '206 passed' }, { code: 2, text: TIKTOK }, { code: 0, text: '206 passed' }];
    const { events, runs } = await build(outputs);
    await waitFor('the slice to carry on past its tests', () => ['checking', 'merging', 'merged', 'done'].includes(stateOf(events()) as string) || !!heldOf(events()), 60000);
    assert.ok(!heldOf(events()), 'nobody is asked');
    const tests = events().filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged);
    assert.deepEqual(tests.map((one) => [one.data.exit, one.data.rerun ?? false]), [[2, false], [0, true]]);
    assert.equal(tests[0].data.stamp, tests[1].data.stamp, 'on the same files');
    assert.ok(runs() >= 2);
    const note = events().find((event): event is LogEvent<'note'> => event.kind === 'note' && /flaky/.test(event.data.text));
    assert.equal(note?.data.text, 'flaky: "tests/unit/test_error_contract_wiring.py::test_paused_collection_is_503" failed, then passed when run again on the same files');
    // (one fix was asked for; the rerun was not a try of the builder's)
    assert.equal(events().filter((event) => event.kind === 'agent_started' && event.data.role === 'build' && event.data.reason === 'tests').length, 1);
  });
});
