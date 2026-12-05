import * as assert from 'node:assert/strict';
import { NOT_ASKED, pipelineWorld, steps } from './pipelineFixture';
import type { LogEvent } from './sliceLog';

const lines = (n: number) => 'x\n'.repeat(n);

suite('The new core: a file left too big fails like a test', function () {
  this.timeout(90000);
  const w = pipelineWorld();

  test('a new 401-line file sends the slice back on the tests-failed path with the file named; split, it merges, with no new kind of event', async () => {
    // (built: a file one line over; given the size report: split in two)
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'big.ts', text: lines(401) }, unless: `file size|${NOT_ASKED}` },
      { write: { path: 'big.ts', text: lines(200) }, only: 'file size: big\\.ts has 401 lines \\(limit 400\\): split it' },
      { write: { path: 'big2.ts', text: lines(201) }, only: 'file size: big\\.ts' },
      { say: 'It has a parser.', only: NOT_ASKED },
    );
    await w.startOn();
    await w.build();
    await w.merged();
    const tests = w.events().filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged);
    assert.equal(tests[0].data.exit, 1, 'the tests passed, the size did not');
    assert.deepEqual(tests[0].data.failures, ['file size: big.ts']);
    assert.equal(tests[0].data.failed, 1);
    assert.match(tests[0].data.tail ?? '', /file size: big\.ts has 401 lines \(limit 400\): split it/);
    assert.equal(tests.at(-1)?.data.exit, 0);
    const fixes = w.events().filter((event): event is LogEvent<'agent_started'> => event.kind === 'agent_started' && event.data.role === 'build');
    assert.deepEqual(fixes.map((event) => event.data.reason), ['build', 'tests']);
    assert.match(fixes[0].data.brief ?? '', /Keep every file you leave at 400 lines or fewer \(700 for a test file\)/);
    assert.ok(!w.kinds().some((kind) => kind.startsWith('held')), w.kinds().join(' '));
    assert.equal(w.read('big.ts'), lines(200));
  });

  test('a 701-line test file in a project with no test command fails the same way, named with its own limit', async () => {
    w.world.agents.Coder.onDispatch = steps(
      { write: { path: 'tests/parser.test.js', text: lines(701) }, unless: `file size|${NOT_ASKED}` },
      { write: { path: 'tests/parser.test.js', text: lines(700) }, only: 'file size: tests/parser\\.test\\.js has 701 lines \\(limit 700\\)' },
      { say: 'It has a parser.', only: NOT_ASKED },
    );
    w.git('rm', '-q', 'package.json');
    w.git('commit', '-q', '-m', 'no tests');
    // (started as `startOn` does, but its baseline is that it has no tests)
    w.world.commands = w.tests;
    w.runtime = await w.world.start();
    await w.runtime.newCore.set(w.repo, true);
    await w.runtime.newCore.settled();
    assert.equal(w.runtime.newCore.baselineOf(w.repo)?.state, 'no_tests');
    await w.build();
    await w.merged();
    const tests = w.events().filter((event): event is LogEvent<'test'> => event.kind === 'test' && !event.data.merged);
    assert.deepEqual(tests.map((one) => [one.data.exit, one.data.none ?? false]), [[1, false], [0, true]]);
    assert.deepEqual(tests[0].data.failures, ['file size: tests/parser.test.js']);
  });
});
