#!/usr/bin/env node
// `npm run check`: runs the independent v3 gates at once, and `test` as soon as `build` is done
// (tests run the built programs). Each gate's output is printed whole when it ends; exits 1 if any gate fails.
import { spawn } from 'node:child_process';

const INDEPENDENT = ['typecheck', 'lint', 'knip', 'check:m0', 'check:fitness'];

/** Runs one npm script with its output captured, and prints it as one block when it ends. */
function gate(script) {
  const started = performance.now();
  return new Promise((resolve) => {
    const child = spawn('npm', ['run', '--silent', script], { stdio: ['ignore', 'pipe', 'pipe'] });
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

const started = performance.now();
const results = await Promise.all([
  ...INDEPENDENT.map(gate),
  gate('build').then((built) => (built ? gate('test') : (console.log('\n── test: skipped, build failed ──'), false))),
]);
const seconds = ((performance.now() - started) / 1000).toFixed(1);
const ok = results.every(Boolean);
console.log(`\nv3 check ${ok ? 'passed' : 'FAILED'} in ${seconds}s`);
process.exitCode = ok ? 0 : 1;
