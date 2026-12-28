// node --test relay-v3/fitness/: engine and server code may not throw a plain Error whose sentence interpolates an ID;
// such failures belong in a structured reason (`problem()` in @relay-v3/contract) so the owner never reads a raw ID.
import assert from 'node:assert/strict';
import { readdirSync, readFileSync } from 'node:fs';
import { dirname, join, relative } from 'node:path';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';

const PACKAGES = join(dirname(fileURLToPath(import.meta.url)), '..', 'packages');
const SCANNED = ['engine/src', 'server/src'];
const ID_IN_PLAIN_ERROR = /new Error\(`[^`\n]*\$\{[^}\n]*[iI]d\b[^}\n]*\}/;

// Every file that still does it, with how many lines do. Counts may only go down: convert a throw, then lower its number
// (or delete the entry). A file not listed here may have none.
const BASELINE = {
  'engine/src/acp/btw-runner.ts': 1,
  'engine/src/efficiency/check-fix.ts': 1,
  'engine/src/git/diff.ts': 2,
  'engine/src/git/merge-queue.ts': 1,
  'engine/src/git/worktrees.ts': 2,
  'engine/src/pipeline/abtest-runner.ts': 5,
  'engine/src/pipeline/adapters.ts': 2,
  'engine/src/pipeline/coordinator.ts': 1,
  'engine/src/pipeline/playbook-runner.ts': 6,
  'engine/src/pipeline/quick-task.ts': 1,
  'engine/src/pipeline/reminders.ts': 3,
  'engine/src/pipeline/resolve-conflict.ts': 1,
  'engine/src/pipeline/revert.ts': 4,
  'engine/src/pipeline/runtime.ts': 1,
  'engine/src/pipeline/trigger-runs.ts': 1,
  'engine/src/pipeline/triggers.ts': 5,
  'engine/src/release/publish-plan.ts': 1,
  'engine/src/release/publish.ts': 1,
  'engine/src/release/runner.ts': 9,
  'engine/src/release/store.ts': 7,
  'engine/src/tools/approval-tools.ts': 14,
  'engine/src/tools/lead-tools.ts': 4,
  'engine/src/tools/pipeline-tools.ts': 5,
  'engine/src/tools/slice-batch.ts': 3,
  'engine/src/tools/tests-jobs.ts': 1,
  'engine/src/tools/verdict.ts': 2,
  'engine/src/tools/worker-read.ts': 1,
  'engine/src/views/chat-reads.ts': 1,
  'engine/src/views/chat-writes.ts': 9,
  'engine/src/views/handover-health.ts': 1,
  'engine/src/views/project-handlers.ts': 6,
  'engine/src/views/triggers-view.ts': 1,
  'engine/src/worker/jobs.ts': 1,
  'engine/src/worker/supervision.ts': 1,
  'server/src/cli/self-update.ts': 1,
  'server/src/control/subscriptions.ts': 5,
  'server/src/http/handover.ts': 1,
  'server/src/http/worker-files.ts': 1,
  'server/src/supervisor/lifecycle.ts': 1,
  'server/src/supervisor/supervisor.ts': 1,
};

function sourceFiles(dir) {
  return readdirSync(dir, { withFileTypes: true }).flatMap((entry) => {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) return sourceFiles(path);
    return /\.tsx?$/.test(entry.name) && !/\.(test|fixture)\./.test(entry.name) ? [path] : [];
  });
}

test('engine and server never add a plain Error with a raw ID in its sentence', () => {
  const grown = SCANNED.flatMap((folder) => sourceFiles(join(PACKAGES, folder))).flatMap((file) => {
    const name = relative(PACKAGES, file).split('\\').join('/');
    const count = readFileSync(file, 'utf8').split('\n').filter((line) => ID_IN_PLAIN_ERROR.test(line)).length;
    return count > (BASELINE[name] ?? 0) ? [`${name}: ${count} (allowed ${BASELINE[name] ?? 0})`] : [];
  });
  assert.deepEqual(grown, []);
});
