#!/usr/bin/env node
// `npm run check`: runs every v3 gate within a bounded CPU budget (see check-budget.mjs), and `test` once `build`
// is done (tests run the built programs). Each gate takes one slot of the budget, except the ones that fan out:
// `test` takes as many slots as it has Vitest workers, and the `node --test` gates take as many as the test files
// they run at once, so none of them runs wider than its share on top of the compilers and linters. Each gate's
// output is printed whole when it ends; exits 1 if any gate fails.
import { spawn } from 'node:child_process';
import { checkBudget, slotPool } from './check-budget.mjs';

// `build` first: `test` waits on it, so it should not queue behind the others, and once `build` ends `test` goes
// ahead of every gate still waiting (the longest gate is the one that decides how long the check takes).
const SINGLE = ['typecheck', 'lint', 'knip'];
// These run `node --test` (through node-test.mjs), which runs several test files at once.
const NODE_TEST = ['check:fitness', 'check:scripts'];
const { budget, workers } = checkBudget();
// Half the budget each, so both can run side by side without going over it.
const nodeTestWidth = Math.max(1, Math.floor(budget / 2));
const pool = slotPool(budget);
// Every child sees the same budget, so nested tools (Vitest, esbuild via GOMAXPROCS, etc.) stay inside it too.
const env = {
  ...process.env,
  RELAY_CPU_BUDGET: String(budget),
  VITEST_MAX_WORKERS: String(workers),
  RELAY_NODE_TEST_CONCURRENCY: String(nodeTestWidth),
  GOMAXPROCS: process.env.GOMAXPROCS || String(budget),
};

/** Runs one npm script with its output captured, and prints it as one block when it ends. */
function gate(script, args = []) {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn('npm', ['run', '--silent', script, ...(args.length ? ['--', ...args] : [])], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env,
    });
    let output = '';
    child.stdout.on('data', (chunk) => (output += chunk));
    child.stderr.on('data', (chunk) => (output += chunk));
    const finish = (ok, detail = '') => {
      const seconds = ((performance.now() - started) / 1000).toFixed(1);
      console.log(`\n── ${script}: ${ok ? 'passed' : 'FAILED'} in ${seconds}s ${detail}──\n${output.trimEnd()}`);
      resolve(ok);
    };
    child.on('error', (error) => finish(false, `(${error.message}) `));
    child.on('close', (code) => finish(code === 0));
  });
}

console.log(`v3 check: CPU budget ${budget}, Vitest workers ${workers}, node --test files at once ${nodeTestWidth} (RELAY_CPU_BUDGET / VITEST_MAX_WORKERS to change)`);
const started = performance.now();
const vitestArgs = [`--maxWorkers=${workers}`, '--minWorkers=1'];
const results = await Promise.all([
  pool.run(1, () => gate('build')).then((built) =>
    built ? pool.run(workers, () => gate('test', vitestArgs), { front: true }) : (console.log('\n── test: skipped, build failed ──'), false)),
  ...SINGLE.map((script) => pool.run(1, () => gate(script))),
  ...NODE_TEST.map((script) => pool.run(nodeTestWidth, () => gate(script))),
]);
const seconds = ((performance.now() - started) / 1000).toFixed(1);
const ok = results.every(Boolean);
console.log(`\nv3 check ${ok ? 'passed' : 'FAILED'} in ${seconds}s`);
process.exitCode = ok ? 0 : 1;
