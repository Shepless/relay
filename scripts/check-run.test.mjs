// node --test relay-v3/scripts/: `npm run check` skips the slow phase after a failed fast gate, and prints failures last.
import assert from 'node:assert/strict';
import { test } from 'node:test';
import { checkPhases, finalReport, gateLine, parseScope, runPhases } from './check-run.mjs';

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

const scope = (value) => `--scope=${JSON.stringify(value)}`;
const shape = (phase) => phase.map(({ script, weight, args }) => [script, weight, args]);

test('a scoped check lints the selected packages and runs them in one pooled Vitest run within the worker slots', () => {
  const [fast, slow] = checkPhases([scope({ packages: ['web'], guards: ['packages/web/src/styles/tokens.test.ts'] })], 3, 2);
  assert.deepEqual(shape(fast), [
    ['typecheck', 1, []], ['lint:paths', 1, ['packages/web', 'packages/web/src/styles/tokens.test.ts']], ['knip', 1, []],
  ]);
  // Fitness runs even for web-only: its typed status scan over packages/web/src is the sliceStatusOf guard.
  assert.deepEqual(shape(slow), [['test', 3, ['--maxWorkers=3', '--minWorkers=1', 'packages/web']], ['check:fitness', 2, []]]);
});

test('a guard outside the selected packages is added to the same Vitest run', () => {
  const parity = 'packages/engine/src/tools/lead-parity.test.ts';
  const [, slow] = checkPhases([scope({ packages: ['contract'], guards: [parity] })], 4, 2);
  assert.deepEqual(shape(slow), [
    ['test', 4, ['--maxWorkers=4', '--minWorkers=1', 'packages/contract', parity]], ['check:fitness', 2, []],
  ]);
});

test('the Node bundles alone are built in the first phase, before the Vitest run that consumes them, for engine and storage', () => {
  for (const pkg of ['engine', 'storage']) {
    const [fast, slow] = checkPhases([scope({ packages: [pkg], guards: [] })], 3, 2);
    assert.deepEqual(shape([fast[0]]), [['build', 1, ['--node']]]);
    assert.ok(slow.some((item) => item.script === 'test'));
  }
  assert.ok(!checkPhases([scope({ packages: ['server'], guards: [] })], 3, 2)[0].some((item) => item.script === 'build'));
});

test('--static with a scope drops only Vitest', () => {
  const [, slow] = checkPhases([scope({ packages: ['engine'], guards: [] }), '--static'], 3, 2);
  assert.deepEqual(slow.map((item) => item.script), ['check:fitness']);
});

test('no selection, a full selection or an unreadable one runs the full check exactly as before', () => {
  const full = checkPhases([], 3, 2);
  for (const arg of [scope({ full: true, reason: 'x' }), scope({ packages: [], guards: [] }), scope({ packages: ['nope'], guards: [] }),
    scope({ packages: ['web'], guards: ['--config=evil'] }), '--scope=not json']) {
    assert.deepEqual(checkPhases([arg], 3, 2), full, arg);
    assert.equal(parseScope([arg]), null);
  }
});

test('a failed scoped gate keeps every started gate\'s output and skips the pooled Vitest run', async () => {
  const scoped = checkPhases([scope({ packages: ['web'], guards: [] })], 3, 2);
  const report = await runPhases(scoped, fakeRun(['typecheck', 'lint:paths'], []));
  assert.deepEqual(report.skipped, ['test', 'check:fitness']);
  const text = finalReport(report, '2.0');
  assert.ok(text.includes('output of typecheck') && text.includes('output of lint:paths') && !text.includes('output of knip'));
});
