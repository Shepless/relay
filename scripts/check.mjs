#!/usr/bin/env node
// `npm run check`: runs every v3 gate within a bounded CPU budget (see check-budget.mjs), in two phases: the fast
// ones first (`build`, `typecheck`, `lint`, `knip`), then the slow ones (`test`, which runs the built programs, and
// the `node --test` gates) only when the first phase passed, so a broken build fails in seconds instead of after a
// full Vitest run. Each gate takes one slot of the budget, except the ones that fan out: `test` takes as many slots
// as it has Vitest workers, and the `node --test` gates take as many as the test files they run at once. Each gate
// prints one line when it ends; the whole output of every failed gate is printed last (see check-run.mjs).
// With `--scope=<json>` (the check-scope selection) only the affected packages are checked: one pooled Vitest run over
// them, and only the gates they can reach (see scopedPhases in check-run.mjs). `--changed-list=<file>` (Relay's
// RELAY_CHANGED_FILES) computes that selection itself; a narrow web-only change then runs as one leaf phase (lint on the
// changed files, the web type check and the related tests together). Without either the full check runs.
// Exits 1 if any gate fails.
import { spawn } from 'node:child_process';
import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { checkBudget, slotPool } from './check-budget.mjs';
import { cacheIsStale, checkPhases, finalReport, gateLine, importGraphKey, runPhases, scopeLine, toolchainKey, widenOnEmpty, withChangedScope } from './check-run.mjs';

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

// Per-worktree caches (dist/cache: ESLint content cache, test type-check build info) die with the worktree's dist/.
// A toolchain change drops them all and an import-graph change drops the ESLint cache (see check-run.mjs), so a stale
// result cannot pass. These keys are checked here only: `npm run lint:paths` run by hand after an install or an import
// edit can replay stale results, so use it through `npm run check`. The release check's `lint` never uses a cache; its
// `typecheck:tests` does reuse the build info, which tsc itself invalidates soundly from file hashes and options.
const CACHE_DIR = 'dist/cache';
const read = (file) => readFileSync(file, 'utf8');

/** Removes `paths` when the key stored in `keyFile` is not `key`, then stores `key` (renamed into place, so never torn). */
function renewCache(keyFile, key, paths) {
  let stored = null;
  try {
    stored = read(keyFile);
  } catch {
    // first run in this worktree
  }
  if (!cacheIsStale(stored, key)) return;
  for (const path of paths) rmSync(path, { recursive: true, force: true });
  mkdirSync(CACHE_DIR, { recursive: true });
  writeFileSync(`${keyFile}.tmp`, key);
  renameSync(`${keyFile}.tmp`, keyFile);
}

const SOURCE = /\.[cm]?[jt]sx?$/;
const sourceFiles = () => readdirSync('packages').flatMap((pkg) => {
  const src = join('packages', pkg, 'src');
  return existsSync(src) ? readdirSync(src, { recursive: true }).filter((file) => SOURCE.test(file)).map((file) => join(src, file)) : [];
});

renewCache(join(CACHE_DIR, 'toolchain.key'), toolchainKey(process.version, read), [CACHE_DIR]);
renewCache(join(CACHE_DIR, 'eslint-graph.key'), importGraphKey(sourceFiles(), read), [join(CACHE_DIR, 'eslint')]);

const { argv, mode } = withChangedScope(process.argv.slice(2), read, existsSync);
const phases = checkPhases(argv, workers, nodeTestWidth);

/** Runs one npm script with its output captured, and prints one line when it ends. */
function gate({ script, args }) {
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
      const result = { script, ok, detail, output, seconds: ((performance.now() - started) / 1000).toFixed(1) };
      console.log(gateLine(result));
      resolve(result);
    };
    child.on('error', (error) => finish(false, `(${error.message}) `));
    child.on('close', (code) => finish(code === 0));
  });
}

console.log(`v3 check: CPU budget ${budget}, Vitest workers ${workers}, node --test files at once ${nodeTestWidth} (RELAY_CPU_BUDGET / VITEST_MAX_WORKERS to change)`);
console.log(scopeLine(mode));
const started = performance.now();
const report = await runPhases(phases, widenOnEmpty((item) => pool.run(item.weight, () => gate(item))));
console.log(finalReport(report, ((performance.now() - started) / 1000).toFixed(1)));
process.exitCode = report.results.every((result) => result.ok) ? 0 : 1;
