// node --test relay-v3/scripts/: `npm run check` skips the slow phase after a failed fast gate, and prints failures last.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPhases, finalReport, gateLine, runPhases } from './check-run.mjs';

const phases = [[{ script: 'build' }, { script: 'lint' }], [{ script: 'test' }, { script: 'check:scripts' }]];
const fakeRun = (failing, ran) => async ({ script }) => {
  ran.push(script);
  return { script, ok: !failing.includes(script), seconds: '1.0', output: `output of ${script}\n` };
};

test('--static omits only Vitest and preserves both phases and their CPU weights', () => {
  const [fast, slow] = checkPhases([], 3, 2);
  assert.deepEqual(fast.map(({ script, weight }) => [script, weight]), [
    ['build', 1], ['typecheck', 1], ['lint', 1], ['knip', 1],
  ]);
  assert.deepEqual(slow, [
    { script: 'test', weight: 3, args: ['--maxWorkers=3', '--minWorkers=1'] },
    { script: 'check:fitness', weight: 2, args: [] },
    { script: 'check:scripts', weight: 2, args: [] },
  ]);
  assert.deepEqual(checkPhases(['--static'], 3, 2), [fast, slow.slice(1)]);
});

test('a failed fast gate lets its phase finish but skips the slow phase', async () => {
  const ran = [];
  const report = await runPhases(phases, fakeRun(['lint'], ran));
  assert.deepEqual(ran, ['build', 'lint']);
  assert.deepEqual(report.skipped, ['test', 'check:scripts']);
  assert.deepEqual(report.results.map((result) => result.ok), [true, false]);
});

test('the slow phase runs when the fast one passes, and its failure is reported without skips', async () => {
  const ran = [];
  const report = await runPhases(phases, fakeRun(['test'], ran));
  assert.deepEqual(ran, ['build', 'lint', 'test', 'check:scripts']);
  assert.deepEqual(report.skipped, []);
});

test('the report ends with every failed gate whole, then the verdict, and names the skipped gates', async () => {
  const report = await runPhases(phases, fakeRun(['build', 'lint'], []));
  const text = finalReport(report, '7.5');
  assert.ok(text.indexOf('skipped (an earlier gate failed): test, check:scripts') < text.indexOf('── build: FAILED'));
  assert.ok(text.indexOf('── build: FAILED') < text.indexOf('── lint: FAILED'));
  assert.ok(text.endsWith('v3 check FAILED in 7.5s'));
  assert.ok(text.includes('output of build') && text.includes('output of lint'));
});

test('a passing check prints only the verdict, and a gate line says what happened', async () => {
  const report = await runPhases(phases, fakeRun([], []));
  assert.equal(finalReport(report, '3.0'), '\nv3 check passed in 3.0s');
  assert.equal(gateLine({ script: 'lint', ok: false, seconds: '2.0', detail: '(spawn failed) ' }), '✗ lint: FAILED in 2.0s (spawn failed)');
  assert.equal(gateLine({ script: 'knip', ok: true, seconds: '1.2' }), '✓ knip: passed in 1.2s');
});
