// node --test relay-v3/scripts/: `npm run check` skips the slow phase after a failed fast gate, and prints failures last.
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { BENCH_TESTS } from './check-budget.mjs';
import { cacheIsStale, checkPhases, finalReport, gateEnv, gateLine, parseScope, runPhases, scopeLine, toolchainKey, widenOnEmpty, withChangedScope } from './check-run.mjs';

const phases = [[{ script: 'build' }, { script: 'lint' }], [{ script: 'test' }, { script: 'check:scripts' }]];
const fakeRun = (failing, ran) => async ({ script }) => {
  ran.push(script);
  return { script, ok: !failing.includes(script), seconds: '1.0', output: `output of ${script}\n` };
};

test('--static omits only Vitest and preserves both phases and their CPU weights', () => {
  const [fast, slow, bench] = checkPhases([], 3, 2);
  assert.deepEqual(fast.map(({ script, weight }) => [script, weight]), [
    ['build', 1], ['typecheck', 1], ['lint', 1], ['knip', 1],
  ]);
  assert.deepEqual(slow, [
    { script: 'test', weight: 3, args: ['--project=unit', '--maxWorkers=3'] },
    { script: 'check:fitness', weight: 2, args: [] },
    { script: 'check:scripts', weight: 2, args: [] },
  ]);
  // the latency benchmarks are left out of the pooled run and runs once, alone, after it
  assert.deepEqual(bench, [{ script: 'test', weight: 1, args: ['--project=bench'] }]);
  assert.deepEqual(checkPhases(['--static'], 3, 2), [fast, slow.slice(1)]);
  // a scoped run has that phase only when it selects a benchmark's package
  const phasesFor = (pkg) => checkPhases([scope({ packages: [pkg], guards: [] })], 3, 2);
  assert.deepEqual(phasesFor('server')[2], bench);
  assert.deepEqual(phasesFor('engine')[2], bench);
  assert.equal(phasesFor('contract').length, 2);
  // a related run has it when either benchmark file is itself selected
  for (const file of BENCH_TESTS) {
    const pkg = file.split('/')[1];
    assert.deepEqual(checkPhases([scope({ packages: [pkg], guards: [], related: [file] })], 3, 2)[2], bench, file);
  }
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
  const [fast, slow] = checkPhases([scope({ packages: ['web'], guards: ['packages/web/tests/tokens.test.ts'] })], 3, 2);
  assert.deepEqual(shape(fast), [
    ['typecheck', 1, []], ['lint:paths', 1, ['packages/web', 'packages/web/tests/tokens.test.ts']], ['knip', 1, []],
  ]);
  // Fitness runs even for web-only: its typed status scan over packages/web/src is the sliceStatusOf guard.
  assert.deepEqual(shape(slow), [['test', 3, ['--project=unit', '--maxWorkers=3', 'packages/web']], ['check:fitness', 2, []]]);
});

test('a guard outside the selected packages is added to the same Vitest run', () => {
  const parity = 'packages/engine/tests/lead-parity.test.ts';
  const [, slow] = checkPhases([scope({ packages: ['contract'], guards: [parity] })], 4, 2);
  assert.deepEqual(shape(slow), [
    ['test', 4, ['--project=unit', '--maxWorkers=4', 'packages/contract', parity]], ['check:fitness', 2, []],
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

const WEB = (name) => `packages/web/src/${name}`;
const leafScope = (leaf, guards = ['packages/web/tests/tokens.test.ts']) => scope({ packages: ['web'], guards, leaf });

const TOKENS = 'packages/web/tests/tokens.test.ts';

test('a leaf web change runs changed-file lint, the web test type check, knip, fitness, related tests and guards together in one phase', () => {
  const phases = checkPhases([leafScope([WEB('screens/Work.tsx'), 'packages/web/tests/work.test.ts'])], 8, 4);
  assert.equal(phases.length, 1);
  const leaf = [WEB('screens/Work.tsx'), 'packages/web/tests/work.test.ts'];
  // The related run takes at most four of the grant's workers; the widened package run takes them all.
  assert.deepEqual(shape(phases[0]), [
    ['lint:paths', 1, [...leaf, TOKENS]], ['typecheck:tests:web', 1, []], ['knip', 1, []],
    ['test:related', 4, ['--maxWorkers=4', ...leaf]], ['test', 1, ['--maxWorkers=1', TOKENS]],
    ['check:fitness', 4, []],
  ]);
  assert.deepEqual(phases[0][3].widen.args, ['--maxWorkers=8', 'packages/web']);
});

test('vitest related is given only the changed files, so a guard can never make it non-empty; a changed guard is not run twice', () => {
  const gates = (leaf) => checkPhases([leafScope(leaf)], 3, 2)[0];
  const related = gates([WEB('a.ts')]).find((item) => item.script === 'test:related');
  assert.deepEqual(related.args, ['--maxWorkers=3', WEB('a.ts')]);
  assert.ok(!gates(['packages/web/tests/a.test.ts']).some((item) => item.script === 'check:fitness'));
  const own = gates([TOKENS]);
  assert.deepEqual(own.find((item) => item.script === 'test:related').args.slice(1), [TOKENS]);
  assert.ok(!own.some((item) => item.script === 'test'));
});

test('--static drops the related tests and guards of a leaf', () => {
  assert.ok(!checkPhases([leafScope([WEB('a.ts')]), '--static'], 3, 2)[0].some((item) => item.script.startsWith('test')));
});

test('a bad leaf list never narrows: it falls back to the package gates', () => {
  const pkg = checkPhases([scope({ packages: ['web'], guards: [] })], 3, 2);
  for (const leaf of [[], ['packages/web/src/a.css'], ['packages/engine/src/a.ts'], ['--config=evil.ts'], Array.from({ length: 21 }, (_, i) => WEB(`f${i}.ts`)), 'x']) {
    assert.deepEqual(checkPhases([scope({ packages: ['web'], guards: [], leaf })], 3, 2), pkg, JSON.stringify(leaf));
  }
  assert.deepEqual(checkPhases([scope({ packages: ['web', 'server'], guards: [], leaf: [WEB('a.ts')] })], 3, 2)[1].map((item) => item.script), ['test', 'check:fitness']);
});

// Counts of the `--reporter=json` reports of `vitest related` (Vitest 3.2.7) for a file no test imports (exit 0).
const NO_RELATED_REPORT = '{"numTotalTestSuites":0,"numPassedTestSuites":0,"numFailedTestSuites":0,"numPendingTestSuites":0,"numTotalTests":0,"success":true,"testResults":[]}';
const SOME_REPORT = '{"numTotalTestSuites":2,"numTotalTests":4,"success":true}';

test('related tests that select no tests by the JSON report widen to the package; a missing or unreadable one widens too', async () => {
  const gate = checkPhases([leafScope([WEB('main.tsx')])], 3, 2)[0].find((item) => item.script === 'test:related');
  const related = async (report, ok = true) => {
    const ran = [];
    let file;
    const run = async (item) => {
      ran.push(item.script);
      if (item.script !== 'test:related') return { script: item.script, ok: true, seconds: '9.0', output: 'ran the package\n' };
      assert.deepEqual(item.args.slice(0, -1), [...gate.args, '--reporter=default', '--reporter=json']);
      file = item.args.at(-1).replace('--outputFile=', '');
      if (report !== null) writeFileSync(file, report);
      // the wording never decides: it says the opposite of the counts
      return { script: item.script, ok, seconds: '4.7', output: report === SOME_REPORT ? 'No test files found' : 'nothing matched' };
    };
    const result = await widenOnEmpty(run)(gate);
    assert.ok(!existsSync(dirname(file)), 'the report folder is removed');
    return { ran, result };
  };
  for (const report of [NO_RELATED_REPORT, '{"numTotalTestSuites":1,"numTotalTests":0}', null, 'not json', '{}']) {
    const { ran, result } = await related(report);
    assert.deepEqual(ran, ['test:related', 'test'], String(report));
    assert.ok(result.detail.includes('widened') && result.output.includes('ran the package'));
  }
  for (const ok of [true, false]) {
    const { ran, result } = await related(SOME_REPORT, ok);
    assert.deepEqual([ran, result.ok], [['test:related'], ok]);
  }
  assert.deepEqual(gate.widen.args, ['--maxWorkers=3', 'packages/web']);
});

const NUL = (...paths) => paths.join('\0');
const present = () => true;

test('a changed-file list is turned into a scope: a leaf stays narrow, anything uncertain or absent is the full check', () => {
  const read = (text) => () => text;
  const { argv: out } = withChangedScope(['--changed-list=/tmp/x'], read(NUL(WEB('a.ts'), 'packages/web/tests/a.test.ts')), present);
  assert.equal(out.length, 1);
  assert.deepEqual(parseScope(out).leaf, [WEB('a.ts'), 'packages/web/tests/a.test.ts']);
  // a removed or renamed source, a shared file, an empty list, an unreadable list and no list at all
  for (const [text, exists] of [[NUL(WEB('a.ts')), () => false], [NUL('package.json'), present], ['', present]]) {
    assert.deepEqual(withChangedScope(['--changed-list=/tmp/x'], read(text), exists).argv, [], text);
  }
  assert.deepEqual(withChangedScope(['--changed-list=/tmp/x'], () => { throw new Error('ENOENT'); }, present).argv, []);
  assert.deepEqual(withChangedScope([], read(NUL(WEB('a.ts'))), present).argv, []);
});

test('the scope mode names what ran and why, and its line is printed from the mode alone', () => {
  const mode = (argv, text, exists = present) => withChangedScope(argv, () => text, exists).mode;
  const unreadable = () => { throw new Error('ENOENT'); };
  const list = '--changed-list=/tmp/x';
  assert.deepEqual(withChangedScope([], unreadable, present).mode, { kind: 'full', reason: 'no changed list' });
  // a release verify passes the flag with no file
  assert.deepEqual(withChangedScope(['--changed-list='], unreadable, present).mode, { kind: 'full', reason: 'no changed list' });
  assert.deepEqual(withChangedScope([list], unreadable, present).mode, { kind: 'full', reason: 'changed list unreadable' });
  assert.deepEqual(mode([list], NUL(WEB('a.ts'), 'packages/web/tests/a.test.ts')), { kind: 'leaf', files: [WEB('a.ts'), 'packages/web/tests/a.test.ts'] });
  assert.deepEqual(mode([list], NUL('packages/engine/tests/pipeline/runner.test.ts', 'packages/server/tests/http.test.ts')), { kind: 'related', files: ['packages/engine/tests/pipeline/runner.test.ts', 'packages/server/tests/http.test.ts'], packages: ['engine', 'server'] });
  assert.deepEqual(mode([list], NUL('packages/engine/src/main.ts')), { kind: 'packages', packages: ['engine', 'server'] });
  assert.equal(scopeLine({ kind: 'related', files: ['a', 'b'], packages: ['engine'] }), 'scope: related (2 files in engine)');
  assert.deepEqual(mode([list], NUL('package.json')), { kind: 'full', reason: 'selection is full' });
  assert.deepEqual(mode([list], NUL(WEB('a.ts')), () => false), { kind: 'full', reason: 'selection is full' });
  // an explicit --scope= is reported as parsed; a malformed one never narrows
  const explicit = `--scope=${JSON.stringify({ packages: ['web'], guards: [] })}`;
  assert.deepEqual(withChangedScope([explicit], unreadable, present).mode, { kind: 'packages', packages: ['web'] });
  assert.deepEqual(withChangedScope(['--scope={'], unreadable, present).mode, { kind: 'full', reason: 'no changed list' });
  assert.equal(scopeLine({ kind: 'leaf', files: ['a', 'b'] }), 'scope: leaf (2 files)');
  assert.equal(scopeLine({ kind: 'packages', packages: ['engine', 'server'] }), 'scope: packages (engine, server)');
  assert.equal(scopeLine({ kind: 'full', reason: 'selection is full' }), 'scope: full (selection is full)');
});

test('a release verify (no changed list) runs the clean, unscoped full check, and a list never overrides --static', () => {
  const full = checkPhases([], 3, 2);
  assert.deepEqual(full.map((phase) => phase.length), [4, 3, 1]);
  assert.deepEqual(checkPhases(withChangedScope([], () => '', present).argv, 3, 2), full);
  // The same project command with RELAY_CHANGED_FILES unset, as a release verify runs it: `--changed-list=` and no file.
  const unset = (file) => { if (file === '') throw new Error('ENOENT'); return NUL(WEB('a.ts')); };
  assert.deepEqual(checkPhases(withChangedScope(['--changed-list='], unset, present).argv, 3, 2), full);
  assert.deepEqual(checkPhases(withChangedScope(['--static', '--changed-list=/x'], () => NUL(WEB('a.ts')), present).argv, 3, 2)[0].map((i) => i.script).includes('test:related'), false);
});

test('a docs-only list runs no gate and says so, while docs beside code keep the code\'s gates', () => {
  const list = ['--changed-list=/tmp/x'];
  const docs = withChangedScope(list, () => NUL('README.md', 'docs/a.md'), present);
  assert.deepEqual(docs.mode, { kind: 'docs', files: ['README.md', 'docs/a.md'] });
  assert.equal(scopeLine(docs.mode), 'scope: docs (2 files)');
  assert.deepEqual(checkPhases(docs.argv, 3, 2), []);
  assert.deepEqual(withChangedScope(list, () => NUL('README.md', WEB('a.ts')), present).mode, { kind: 'leaf', files: [WEB('a.ts')] });
  assert.equal(withChangedScope(list, () => NUL('docs/a.md'), () => false).mode.kind, 'full');
});

test('a docs selection off the allowlist or mixed with packages never skips the check', () => {
  const none = { packages: [], guards: [] };
  for (const value of [{ ...none, docs: [] }, { ...none, docs: ['package.json'] }, { ...none, docs: ['docs/../a.md'] }, { ...none, docs: 'README.md' },
    { packages: ['web'], guards: [], docs: ['README.md'] }, { ...none, docs: ['README.md'], full: true }]) {
    assert.equal(parseScope([scope(value)]), null, JSON.stringify(value));
  }
});

test('the toolchain key changes with the lockfile, a config or the Node version, and the cache is then stale', () => {
  const files = { 'package-lock.json': 'a', '.oxlintrc.json': 'b' };
  const read = (contents) => (file) => {
    if (!(file in contents)) throw new Error('ENOENT');
    return contents[file];
  };
  const base = toolchainKey('v22.20.0', read(files));
  assert.equal(base, toolchainKey('v22.20.0', read(files)));
  assert.equal(cacheIsStale(base, base), false);
  for (const changed of [toolchainKey('v22.21.0', read(files)), toolchainKey('v22.20.0', read({ ...files, 'package-lock.json': 'c' })),
    toolchainKey('v22.20.0', read({ ...files, 'tsconfig.test.node.json': '{}' })), toolchainKey('v22.20.0', read({ ...files, 'tsconfig.test.web.json': '{}' })), toolchainKey('v22.20.0', read({ ...files, 'packages/web/tsconfig.json': '{}' })),
    toolchainKey('v22.20.0', read({ ...files, 'node_modules/typescript-native/package.json': '7.1.2' }))]) {
    assert.equal(cacheIsStale(base, changed), true);
  }
  assert.equal(cacheIsStale(null, base), true);
});

test('the test type check keeps its build info per worktree under dist/ and linting uses no cache', async () => {
  const { readFileSync } = await import('node:fs');
  const pkg = JSON.parse(readFileSync(new URL('../package.json', import.meta.url), 'utf8'));
  const testConfigs = ['node', 'web'].map((kind) => JSON.parse(readFileSync(new URL(`../tsconfig.test.${kind}.json`, import.meta.url), 'utf8')));
  assert.doesNotMatch(`${pkg.scripts.lint} ${pkg.scripts['lint:paths']}`, /cache/);
  for (const testConfig of testConfigs) {
    assert.equal(testConfig.compilerOptions.incremental, true);
    assert.match(testConfig.compilerOptions.tsBuildInfoFile, /^\.\/dist\/cache\//);
  }
});

test('every package test file is type-checked by exactly one of the Node and Web test configs', async () => {
  const { readFileSync, readdirSync } = await import('node:fs');
  const root = new URL('../', import.meta.url);
  const globRegex = (glob) => new RegExp(`^${glob.replace(/\./g, '\\.').replace(/\*\*\/|\*/g, (token) => (token === '*' ? '[^/]*' : '(?:.*/)?'))}$`);
  const matchers = ['node', 'web'].map((kind) =>
    JSON.parse(readFileSync(new URL(`tsconfig.test.${kind}.json`, root), 'utf8')).include.map(globRegex));
  const tests = readdirSync(new URL('packages/', root), { recursive: true })
    .filter((file) => /^[a-z]+\/(?:src|tests)\/.*\.test\.tsx?$/.test(file));
  assert.ok(tests.length > 100);
  for (const file of tests) {
    const owners = matchers.filter((patterns) => patterns.some((re) => re.test(`packages/${file}`)));
    assert.equal(owners.length, 1, file);
  }
});

const REL = (pkg, name) => `packages/${pkg}/src/${name}`;
const PARITY = 'packages/engine/tests/lead-parity.test.ts';
const relatedScope = (packages, related, guards = []) => scope({ packages, guards, related });

test('a backend related run builds Node bundles, type checks, lints the files, then runs related tests, guards and fitness', () => {
  const related = [REL('engine', 'tools/ops-tools.ts')];
  const [fast, slow] = checkPhases([relatedScope(['engine'], related, [PARITY])], 6, 2);
  assert.deepEqual(shape(fast), [['build', 1, ['--node']], ['typecheck', 1, []], ['lint:paths', 1, [...related, PARITY]], ['knip', 1, []]]);
  assert.deepEqual(shape(slow), [
    ['test:related', 4, ['--project=unit', '--maxWorkers=4', ...related]], ['check:fitness', 2, []], ['test', 1, ['--maxWorkers=1', PARITY]],
  ]);
  assert.deepEqual(slow[0].widen, { script: 'test', weight: 6, args: ['--project=unit', '--maxWorkers=6', 'packages/engine'] });
});

test('a narrowed related run leaves fitness its slots, and only a full or widened run takes the whole grant', () => {
  const [, [related, fitness]] = checkPhases([relatedScope(['engine'], [REL('engine', 'a.ts')])], 8, 4);
  assert.ok(related.weight + fitness.weight <= 8);
  assert.equal(related.widen.weight, 8);
  const [, [full, fullFitness]] = checkPhases([], 8, 4);
  assert.deepEqual([full.script, full.weight, fullFitness.script], ['test', 8, 'check:fitness']);
  assert.ok(full.weight + fullFitness.weight > 8);
});

test('every Vitest gate gets its own slot weight as the worker limit, over an inherited one', () => {
  const parent = { VITEST_MAX_WORKERS: '8', PATH: 'x' };
  const selections = [[], [relatedScope(['engine'], [REL('engine', 'a.ts')], [BENCH_TESTS[1]])], [leafScope([WEB('a.ts')])]];
  const gates = selections.flatMap((argv) => checkPhases(argv, 8, 4).flat())
    .flatMap((gate) => (gate.widen ? [gate, gate.widen] : [gate]))
    .filter((gate) => gate.script.startsWith('test'));
  for (const gate of gates) {
    const limit = gate.args.find((arg) => arg.startsWith('--maxWorkers='))?.split('=')[1]
      ?? (gate.args.includes('--project=bench') ? '1' : undefined);
    assert.deepEqual(gateEnv(parent, gate), { ...parent, VITEST_MAX_WORKERS: limit }, gate.args.join(' '));
  }
});

// Real Vitest, not the planned arguments: each file says it started, then watches for the other one.
test('two benchmark files never run together under a higher inherited worker limit', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'relay-bench-'));
  try {
    writeFileSync(join(dir, 'vitest.config.mjs'), 'export default { test: { globals: true, maxWorkers: 1 } };\n');
    for (const [own, other] of [['a', 'b'], ['b', 'a']]) {
      writeFileSync(join(dir, `${own}.test.mjs`), `
        import { existsSync, writeFileSync, rmSync } from 'node:fs';
        test('runs alone', async () => {
          writeFileSync(${JSON.stringify(join(dir, own))}, '');
          for (const end = Date.now() + 1500; Date.now() < end;) {
            expect(existsSync(${JSON.stringify(join(dir, other))})).toBe(false);
            await new Promise((resolve) => setTimeout(resolve, 20));
          }
          rmSync(${JSON.stringify(join(dir, own))});
        });
      `);
    }
    const bench = checkPhases([], 8, 4).at(-1)[0];
    const vitest = fileURLToPath(new URL('../node_modules/vitest/vitest.mjs', import.meta.url));
    const child = spawn(process.execPath, [vitest, 'run', '--root', dir, '--config', join(dir, 'vitest.config.mjs')], {
      env: gateEnv({ ...process.env, VITEST_MAX_WORKERS: '8' }, bench),
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const [code] = await once(child, 'close');
    assert.equal(code, 0, output);
    assert.match(output, /2 passed/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('a related run skips Node bundles without engine or storage, never repeats a changed guard, and --static drops tests', () => {
  const server = [REL('server', 'boot.ts')];
  assert.ok(!checkPhases([relatedScope(['server'], server)], 3, 2)[0].some((item) => item.script === 'build'));
  assert.ok(checkPhases([relatedScope(['storage', 'engine', 'server'], [REL('storage', 'db.ts')])], 3, 2)[0].some((item) => item.script === 'build'));
  const guard = checkPhases([relatedScope(['engine'], [PARITY], [PARITY])], 3, 2)[1];
  assert.deepEqual(guard.map((item) => item.script), ['test:related', 'check:fitness']);
  assert.deepEqual(checkPhases([relatedScope(['server'], server), '--static'], 3, 2)[1].map((item) => item.script), ['check:fitness']);
});

test('a related run is widened to the full packages when it selects no tests, and a bad list falls back to the package gates', async () => {
  const gate = checkPhases([relatedScope(['engine'], [REL('engine', 'a.ts')])], 3, 2)[1][0];
  assert.equal(gate.widen.args.at(-1), 'packages/engine');
  const pkg = checkPhases([scope({ packages: ['engine'], guards: [] })], 3, 2);
  for (const related of [[], ['packages/web/src/a.ts'], [REL('engine', 'a.css')], ['--config=evil.ts'], 'x', Array.from({ length: 21 }, (_, i) => REL('engine', `f${i}.ts`))]) {
    assert.deepEqual(checkPhases([relatedScope(['engine'], related)], 3, 2), pkg, JSON.stringify(related));
  }
});
