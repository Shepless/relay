// node --test relay-v3/scripts/: a small soak of the real engine, crashed by SIGKILL at each crash point, ends clean.
import assert from 'node:assert/strict';
import { existsSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { test } from 'node:test';
import { problemsOf, soak } from './soak.mjs';

// Memory-backed where there is one: the lag budget is the engine's own, not the host disk's while other checks run.
const scratch = existsSync('/dev/shm') ? '/dev/shm' : tmpdir();

test('projects killed mid-build, mid-merge and mid-release restart with every slice released, clean databases and a sound backup', async () => {
  const report = await soak({ projects: 3, rounds: 1, scratch });

  assert.deepEqual(problemsOf(report), []);
  assert.deepEqual(report.projects.map((project) => [project.crash, project.reached, project.interrupted > 0]), [
    ['build', true, true], ['merge', true, true], ['release', true, true],
  ]);
  assert.deepEqual(report.kinds, ['feature', 'bugfix', 'docs', 'revert', 'spike']);
  assert.ok(report.projects.every((project) => project.spilled > 0 && project.integrity === 'ok' && project.fkRows === 0));
  assert.ok(report.lagP99Ms > 0 && report.lagP99Ms < 25, `lag p99 ${report.lagP99Ms} ms`);
});
