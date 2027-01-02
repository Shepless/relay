import { statSync } from 'node:fs';
import { BaseSequencer } from 'vitest/node';

// Measured slowest integration suites, slowest first. Starting them at the very beginning keeps every worker busy
// until the end instead of leaving cores idle behind a slow file that starts late.
const HEAVY_FIRST = [
  'packages/engine/src/git/merge-queue.test.ts',
  'packages/engine/src/pipeline/remote.test.ts',
  'packages/engine/src/pipeline/remote-recovery.test.ts',
  'packages/engine/src/pipeline/coordinator.test.ts',
  'packages/engine/src/pipeline/adapters.test.ts',
  'packages/engine/src/pipeline/workflow-runner.test.ts',
  'packages/engine/src/git/milestone-branch.test.ts',
  'packages/engine/src/architecture/archify-adapter.test.ts',
  'packages/engine/src/git/worktrees.test.ts',
  'packages/engine/src/git/merge-batch.test.ts',
  'packages/web/src/screens/LeadChat.test.tsx',
  'packages/engine/src/pipeline/playbook-runner.test.ts',
  'packages/server/src/control/server-ops.test.ts',
  'packages/engine/src/views/chat.test.ts',
  'packages/web/src/screens/Workflows.test.tsx',
  'packages/web/src/screens/Work.test.tsx',
  'packages/engine/src/pipeline/m54-rebase-healing.test.ts',
  'packages/engine/src/pipeline/crash-restart.test.ts',
  'packages/engine/src/pipeline/exit-gate.test.ts',
];

const heavyRank = (path) => {
  const normalized = path.replaceAll('\\', '/');
  const index = HEAVY_FIRST.findIndex((heavy) => normalized.endsWith(`/${heavy}`) || normalized === heavy);
  return index === -1 ? Number.POSITIVE_INFINITY : index;
};

const sizeOnDisk = (path) => {
  try {
    return statSync(path).size;
  } catch {
    // A file that vanished or is virtual just counts as small; ordering must never fail a run.
    return 0;
  }
};

/** Known heavy files first (in the listed order), then the rest largest-first. Stable for ties. */
export function orderTestSpecs(specs, sizeOf = sizeOnDisk) {
  return specs
    .map((spec, position) => ({ spec, position, rank: heavyRank(spec.moduleId), size: sizeOf(spec.moduleId) }))
    .sort((a, b) => (a.rank === b.rank ? 0 : a.rank < b.rank ? -1 : 1) || b.size - a.size || a.position - b.position)
    .map(({ spec }) => spec);
}

export class SlowestFirstSequencer extends BaseSequencer {
  async sort(files) {
    return orderTestSpecs(files);
  }
}
