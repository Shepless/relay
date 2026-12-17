// The scheduling and reporting rules of `npm run check` (see check.mjs), kept free of processes so they are testable.

export function checkPhases(argv, workers, nodeTestWidth) {
  const fast = ['build', 'typecheck', 'lint', 'knip'].map((script) => ({ script, weight: 1, args: [] }));
  const slow = ['check:fitness', 'check:scripts'].map((script) => ({ script, weight: nodeTestWidth, args: [] }));
  if (!argv.includes('--static')) {
    slow.unshift({ script: 'test', weight: workers, args: [`--maxWorkers=${workers}`, '--minWorkers=1'] });
  }
  return [fast, slow];
}

/**
 * Runs the phases in order, each one's gates side by side, and stops at the first phase with a failed gate: the
 * later phases are the slow ones (Vitest) and their result would not change the outcome. `run(gate)` resolves to
 * `{ script, ok, seconds, output, detail }`. Returns what ran and the scripts of the gates that never started.
 */
export async function runPhases(phases, run) {
  const results = [];
  for (const [index, phase] of phases.entries()) {
    const done = await Promise.all(phase.map(run));
    results.push(...done);
    if (!done.every((result) => result.ok)) {
      return { results, skipped: phases.slice(index + 1).flat().map((gate) => gate.script) };
    }
  }
  return { results, skipped: [] };
}

/** One line for a finished gate, printed as it ends so a long check shows progress. */
export function gateLine({ script, ok, seconds, detail = '' }) {
  return `${ok ? '✓' : '✗'} ${script}: ${ok ? 'passed' : 'FAILED'} in ${seconds}s ${detail}`.trimEnd();
}

/**
 * The closing report: skipped gates in one line, then the whole output of every failed gate, then the verdict.
 * Failures go last because the check log is truncated from the front, and the error is what must survive.
 */
export function finalReport({ results, skipped }, seconds) {
  const failed = results.filter((result) => !result.ok);
  const lines = [];
  if (skipped.length > 0) lines.push(`\n− skipped (an earlier gate failed): ${skipped.join(', ')}`);
  for (const result of failed) lines.push(`\n── ${result.script}: FAILED in ${result.seconds}s ${result.detail ?? ''}──\n${result.output.trimEnd()}`);
  lines.push(`\nv3 check ${failed.length === 0 ? 'passed' : 'FAILED'} in ${seconds}s`);
  return lines.join('\n');
}
