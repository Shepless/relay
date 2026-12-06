import * as assert from 'node:assert/strict';
import { slowTask, type SlowTaskDeps } from './slowTask';

/** A clock moved by hand, a log kept in a list, and a statement count the work moves. */
function fixture() {
  let now = 1_000;
  let statements = 0;
  const lines: Array<[string, unknown]> = [];
  const deps: SlowTaskDeps = { clock: { now: () => now }, log: { info: (event, facts) => void lines.push([event, facts]) }, statements: () => statements };
  return { deps, lines, pass: (ms: number, ran = 0) => ((now += ms), (statements += ran)) };
}

suite('slowTask', () => {
  test('work over a quarter of a second is named with its time and statements; quicker work logs nothing', async () => {
    const { deps, lines, pass } = fixture();
    slowTask('quick', () => pass(250, 3), deps);
    slowTask('plan.settle', () => pass(400, 7), deps);
    await slowTask('releases.sync', async () => {
      pass(300, 2);
      await Promise.resolve();
      pass(200, 1);
    }, deps);
    assert.deepEqual(lines, [
      ['engine.slow_task', { name: 'plan.settle', ms: 400, statements: 7 }],
      ['engine.slow_task', { name: 'releases.sync', ms: 500, statements: 3, syncMs: 300 }],
    ]);
  });

  test('results and errors pass through unchanged, and slow work that fails is still named', async () => {
    const { deps, lines, pass } = fixture();
    assert.equal(slowTask('a', () => 42, deps), 42);
    assert.equal(await slowTask('b', async () => 'done', deps), 'done');
    const broken = new Error('broken');
    assert.throws(() => slowTask('c', () => (pass(300), (() => { throw broken; })()), deps), (error) => error === broken);
    await assert.rejects(slowTask('d', () => Promise.reject(broken), deps), (error) => error === broken);
    assert.deepEqual(lines.map(([, facts]) => (facts as { name: string }).name), ['c']);
  });
});
