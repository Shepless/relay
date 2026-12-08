#!/usr/bin/env node
// `node scripts/node-test.mjs <files or globs>`: `node --test` held to the check's CPU budget (see check-budget.mjs).
// Node's test runner would otherwise run as many test files at once as the host has cores, less one.
import { spawn } from 'node:child_process';
import { nodeTestConcurrency } from './check-budget.mjs';

const args = ['--test', `--test-concurrency=${nodeTestConcurrency()}`, ...process.argv.slice(2)];
const child = spawn(process.execPath, args, { stdio: 'inherit' });
child.on('error', (error) => {
  console.error(error.message);
  process.exitCode = 1;
});
child.on('close', (code, signal) => {
  process.exitCode = code ?? (signal ? 1 : 0);
});
