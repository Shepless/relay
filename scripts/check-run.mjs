// The scheduling and reporting rules of `npm run check` (see check.mjs), kept free of processes so they are testable.

const SCOPE_PACKAGES = ['contract', 'storage', 'engine', 'server', 'web'];
const GUARD = /^packages\/[a-z]+\/src\/[\w./-]+\.test\.tsx?$/;

/**
 * The check-scope selection passed as `--scope=<json>` (`{ packages, guards }`, see check-scope.mjs), or null for the
 * full check. Anything missing, unreadable or `full` is null: a malformed selection must never narrow the check.
 */
export function parseScope(argv) {
  const raw = argv.find((arg) => arg.startsWith('--scope='));
  if (raw === undefined) return null;
  try {
    const { full, packages, guards } = JSON.parse(raw.slice('--scope='.length));
    const valid = full !== true && Array.isArray(packages) && Array.isArray(guards)
      && packages.every((pkg) => SCOPE_PACKAGES.includes(pkg)) && guards.every((guard) => typeof guard === 'string' && GUARD.test(guard))
      && packages.length + guards.length > 0;
    return valid ? { packages: SCOPE_PACKAGES.filter((pkg) => packages.includes(pkg)), guards } : null;
  } catch {
    return null;
  }
}

/** Scoped phases: the selected packages' lint, one pooled Vitest run over them, and the fitness gates. */
function scopedPhases(scope, workers, nodeTestWidth, withTests) {
  const dirs = scope.packages.map((pkg) => `packages/${pkg}`);
  // lead-tools, crash-restart (engine) and the migrator CLI test (storage) run the built Node bundles, so those
  // packages build them (not the web app, which no test runs) in the first phase, before the Vitest run.
  const needsBundles = scope.packages.includes('engine') || scope.packages.includes('storage');
  const fast = [
    ...(needsBundles ? [{ script: 'build', weight: 1, args: ['--node'] }] : []),
    { script: 'typecheck', weight: 1, args: [] },
    { script: 'lint:paths', weight: 1, args: [...dirs, ...scope.guards] },
    { script: 'knip', weight: 1, args: [] },
  ];
  // Fitness runs for every selection, web-only too: its typed status scan over packages/web/src is the only
  // enforcement that screens derive slice status solely from `sliceStatusOf`.
  const slow = [{ script: 'check:fitness', weight: nodeTestWidth, args: [] }];
  if (withTests) {
    const guards = scope.guards.filter((guard) => !dirs.some((dir) => guard.startsWith(`${dir}/`)));
    slow.unshift({ script: 'test', weight: workers, args: [`--maxWorkers=${workers}`, '--minWorkers=1', ...dirs, ...guards] });
  }
  return [fast, slow];
}

export function checkPhases(argv, workers, nodeTestWidth) {
  const withTests = !argv.includes('--static');
  const scope = parseScope(argv);
  if (scope) return scopedPhases(scope, workers, nodeTestWidth, withTests);
  const fast = ['build', 'typecheck', 'lint', 'knip'].map((script) => ({ script, weight: 1, args: [] }));
  const slow = ['check:fitness', 'check:scripts'].map((script) => ({ script, weight: nodeTestWidth, args: [] }));
  if (withTests) {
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
