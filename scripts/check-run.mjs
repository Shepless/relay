// The scheduling and reporting rules of `npm run check` (see check.mjs), kept free of processes so they are testable.
import { createHash } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BENCH_TESTS } from './check-budget.mjs';
import { checkScope, DOC_FILE, LEAF_FILE, MAX_LEAF_FILES, RELATED_FILE } from './check-scope.mjs';

const SCOPE_PACKAGES = ['contract', 'storage', 'engine', 'server', 'web'];
const TEST_FILE = /\.test\.tsx?$/;
/**
 * Vitest workers for a leaf or backend related run, never above the grant. More workers barely help: on 21 related files 4 took
 * ~16 s against ~13 s at 8 or 14, so 4 leaves the slots to the gates beside it (measurements in the slice's leaf-parity report).
 */
const LEAF_WORKERS = 4;
const GUARD = /^packages\/[a-z]+\/(?:src|tests)\/[\w./-]+\.test\.tsx?$/;

/**
 * The check-scope selection passed as `--scope=<json>` (`{ packages, guards }` or `{ docs }`, see check-scope.mjs), or
 * null for the full check. Anything missing, unreadable or `full` is null: a malformed selection must never narrow the check.
 */
export function parseScope(argv) {
  const raw = argv.find((arg) => arg.startsWith('--scope='));
  if (raw === undefined) return null;
  try {
    const { full, packages, guards, leaf, related, docs } = JSON.parse(raw.slice('--scope='.length));
    if (docs !== undefined) return docsScope({ full, packages, guards, docs });
    const valid = full !== true && Array.isArray(packages) && Array.isArray(guards)
      && packages.every((pkg) => SCOPE_PACKAGES.includes(pkg)) && guards.every((guard) => typeof guard === 'string' && GUARD.test(guard))
      && packages.length + guards.length > 0;
    if (!valid) return null;
    return { packages: SCOPE_PACKAGES.filter((pkg) => packages.includes(pkg)), guards, leaf: validLeaf(leaf, packages), related: validRelated(related, packages) };
  } catch {
    return null;
  }
}

/** A docs-only selection, else null: docs beside any package or guard, or a path off the allowlist, is not trusted. */
function docsScope({ full, packages, guards, docs }) {
  const none = (list) => Array.isArray(list) && list.length === 0;
  const valid = full !== true && none(packages) && none(guards) && Array.isArray(docs) && docs.length > 0
    && docs.every((file) => typeof file === 'string' && DOC_FILE.test(file) && !file.split('/').includes('..'));
  return valid ? { packages: [], guards: [], leaf: null, related: null, docs } : null;
}

/** The leaf file list when it is a small web-only one, else null: a bad leaf only widens the run to the package gates. */
function validLeaf(leaf, packages) {
  const ok = Array.isArray(leaf) && leaf.length > 0 && leaf.length <= MAX_LEAF_FILES && leaf.every((file) => typeof file === 'string' && LEAF_FILE.test(file));
  return ok && packages.length === 1 && packages[0] === 'web' ? leaf : null;
}

/** The related file list when it is small, plain and inside the selected packages, else null: a bad list only widens to the package gates. */
function validRelated(related, packages) {
  const ok = Array.isArray(related) && related.length > 0 && related.length <= MAX_LEAF_FILES
    && related.every((file) => typeof file === 'string' && RELATED_FILE.test(file) && packages.includes(file.split('/')[1]));
  return ok ? related : null;
}

/**
 * The leaf gate: changed-file lint, the web test type check (which also builds the web project's declarations), knip and the tests related to
 * the changed files, side by side in one phase. `vitest related` is given the changed files alone (changed tests are
 * run because it always runs a test file it is named), so an edit nothing tests selects no file and widens to the whole
 * package (see widenOnEmpty). The guards run in their own `vitest run`: named to `related` they would always make it
 * non-empty and hide that widening. Test sources are typed on every leaf, since Vitest strips types and a source edit
 * can break a test's call. Fitness runs when production source changed, because its typed `sliceStatusOf` scan reads it.
 */
function leafPhases(scope, workers, nodeTestWidth, withTests) {
  const guards = scope.guards.filter((guard) => !scope.leaf.includes(guard));
  const gates = [
    { script: 'lint:paths', weight: 1, args: [...scope.leaf, ...guards] },
    { script: 'typecheck:tests:web', weight: 1, args: [] },
    { script: 'knip', weight: 1, args: [] },
  ];
  if (withTests) {
    // A related run is a handful of files, so it takes a few slots and starts beside the other gates (the slot pool is
    // first-come, and the whole grant would hold it back until they all ended); only the widened package run takes all.
    const related = Math.min(workers, LEAF_WORKERS);
    gates.push({
      script: 'test:related', weight: related, args: [`--maxWorkers=${related}`, ...scope.leaf],
      widen: { script: 'test', weight: workers, args: [`--maxWorkers=${workers}`, 'packages/web'] },
    });
    if (guards.length > 0) gates.push({ script: 'test', weight: 1, args: ['--maxWorkers=1', ...guards] });
  }
  if (scope.leaf.some((file) => !TEST_FILE.test(file))) gates.push({ script: 'check:fitness', weight: nodeTestWidth, args: [] });
  return [gates];
}

/** The latency benchmarks' own last phase: nothing else of this check runs beside it. */
const BENCH_PHASE = [{ script: 'test', weight: 1, args: ['--project=bench'] }];

/**
 * Backend related run: the package gates' fast phase (Node bundles when engine or storage is selected, type check, changed-file
 * lint, knip), then tests related to the changed files beside the explicit guards and fitness. An edit nothing tests widens
 * the related run to the full selected packages (see widenOnEmpty).
 */
function relatedPhases(scope, workers, nodeTestWidth, withTests) {
  const dirs = scope.packages.map((pkg) => `packages/${pkg}`);
  const guards = scope.guards.filter((guard) => !scope.related.includes(guard));
  const fast = [
    ...(scope.packages.some((pkg) => pkg === 'engine' || pkg === 'storage') ? [{ script: 'build', weight: 1, args: ['--node'] }] : []),
    { script: 'typecheck', weight: 1, args: [] },
    { script: 'lint:paths', weight: 1, args: [...scope.related, ...scope.guards] },
    { script: 'knip', weight: 1, args: [] },
  ];
  const slow = [{ script: 'check:fitness', weight: nodeTestWidth, args: [] }];
  if (withTests) {
    // Capped like a leaf's, so fitness starts beside it; the widened package run takes the whole grant.
    const related = Math.min(workers, LEAF_WORKERS);
    slow.unshift({
      script: 'test:related', weight: related, args: ['--project=unit', `--maxWorkers=${related}`, ...scope.related],
      widen: { script: 'test', weight: workers, args: ['--project=unit', `--maxWorkers=${workers}`, ...dirs] },
    });
    if (guards.length > 0) slow.push({ script: 'test', weight: 1, args: ['--maxWorkers=1', ...guards] });
  }
  const bench = withTests && [...scope.related, ...scope.guards].some((path) => BENCH_TESTS.includes(path));
  return bench ? [fast, slow, BENCH_PHASE] : [fast, slow];
}

/** Scoped phases: the selected packages' lint, one pooled Vitest run over them, the fitness gates, then the benchmarks. */
function scopedPhases(scope, workers, nodeTestWidth, withTests) {
  if (scope.leaf) return leafPhases(scope, workers, nodeTestWidth, withTests);
  if (scope.related) return relatedPhases(scope, workers, nodeTestWidth, withTests);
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
    slow.unshift({ script: 'test', weight: workers, args: ['--project=unit', `--maxWorkers=${workers}`, ...dirs, ...guards] });
  }
  const bench = withTests && [...dirs, ...scope.guards].some((path) => BENCH_TESTS.some((file) => file === path || file.startsWith(`${path}/`)));
  return bench ? [fast, slow, BENCH_PHASE] : [fast, slow];
}

export function checkPhases(argv, workers, nodeTestWidth) {
  const withTests = !argv.includes('--static');
  const scope = parseScope(argv);
  if (scope?.docs) return [];
  if (scope) return scopedPhases(scope, workers, nodeTestWidth, withTests);
  const fast = ['build', 'typecheck', 'lint', 'knip'].map((script) => ({ script, weight: 1, args: [] }));
  const slow = ['check:fitness', 'check:scripts'].map((script) => ({ script, weight: nodeTestWidth, args: [] }));
  if (withTests) {
    slow.unshift({ script: 'test', weight: workers, args: ['--project=unit', `--maxWorkers=${workers}`] });
  }
  return withTests ? [fast, slow, BENCH_PHASE] : [fast, slow];
}

/**
 * The environment of one gate's process. Vitest lets VITEST_MAX_WORKERS override both `--maxWorkers` and a project's
 * `maxWorkers`, so each gate gets its own slot weight there, never one value for the whole check.
 */
export const gateEnv = (env, { weight }) => ({ ...env, VITEST_MAX_WORKERS: String(weight) });

/** True unless Vitest's JSON report at `file` counts some tests: a missing or unreadable report proves nothing ran. */
function ranNoTests(file) {
  try {
    const { numTotalTestSuites, numTotalTests } = JSON.parse(readFileSync(file, 'utf8'));
    return !(numTotalTestSuites > 0 && numTotalTests > 0);
  } catch {
    return true;
  }
}

/** Runs a Vitest gate with a JSON report beside its printed one, and says whether it selected no tests. */
async function runCounted(run, gate) {
  const dir = mkdtempSync(join(tmpdir(), 'relay-related-'));
  const report = join(dir, 'report.json');
  try {
    const result = await run({ ...gate, args: [...gate.args, '--reporter=default', '--reporter=json', `--outputFile=${report}`] });
    return { result, empty: ranNoTests(report) };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/**
 * `run` that reruns a gate's `widen` gate when it selected no tests at all, so a leaf run is never green on nothing:
 * `vitest related` exits 0 when nothing relates to the files.
 */
export function widenOnEmpty(run) {
  return async (gate) => {
    if (!gate.widen) return run(gate);
    const { result, empty } = await runCounted(run, gate);
    if (!empty) return result;
    const wide = await run(gate.widen);
    return { ...wide, detail: `(no related tests, widened to the package) ${wide.detail ?? ''}` };
  };
}

/** What the `--scope=` in `argv` selects, as a mode: `docs`, `leaf`, `related`, `packages`, or `full` for `fullReason` when none narrows. */
function scopeMode(argv, fullReason) {
  const scope = parseScope(argv);
  if (scope === null) return { kind: 'full', reason: fullReason };
  if (scope.docs) return { kind: 'docs', files: scope.docs };
  if (scope.leaf) return { kind: 'leaf', files: scope.leaf };
  if (scope.related) return { kind: 'related', files: scope.related, packages: [...new Set(scope.related.map((file) => file.split('/')[1]))] };
  return { kind: 'packages', packages: scope.packages };
}

/**
 * The effective argv and the scope mode it runs (`{ kind: 'docs', files }`, `{ kind: 'leaf', files }`, `{ kind: 'packages', packages }` or
 * `{ kind: 'full', reason }`), for the changed-file list named by `--changed-list=<file>` (NUL-separated repository
 * paths, as Relay writes them). The argv gets a `--scope=` for it, or stays without one when there is no list, it
 * cannot be read, or it selects the full check. A path that no longer exists counts as deleted, so a rename or removal
 * widens. Without a list an explicit `--scope=` is reported as it is. `read(file)` returns the text; `exists(path)`.
 */
export function withChangedScope(argv, read, exists) {
  const flag = argv.find((arg) => arg.startsWith('--changed-list='));
  const rest = argv.filter((arg) => arg !== flag && !arg.startsWith('--scope='));
  if (flag === undefined) return { argv, mode: scopeMode(argv, 'no changed list') };
  const listFile = flag.slice('--changed-list='.length);
  // An empty value is a release verify, where RELAY_CHANGED_FILES is unset: no list at all, not a broken one.
  if (listFile === '') return { argv: rest, mode: { kind: 'full', reason: 'no changed list' } };
  let text;
  try {
    text = read(listFile);
  } catch {
    return { argv: rest, mode: { kind: 'full', reason: 'changed list unreadable' } };
  }
  const changes = text.split('\0').filter((path) => path !== '').map((path) => ({ path, status: exists(path) ? 'M' : 'D' }));
  const scope = checkScope(changes);
  if (scope.full) return { argv: rest, mode: { kind: 'full', reason: 'selection is full' } };
  const narrowed = [...rest, `--scope=${JSON.stringify(scope)}`];
  return { argv: narrowed, mode: scopeMode(narrowed, 'selection is full') };
}

/** The one `scope: ...` line `npm run check` prints, so a silent fallback to the full suite shows in the log. */
export function scopeLine({ kind, reason, packages, files }) {
  if (kind === 'docs') return `scope: docs (${files.length} files)`;
  if (kind === 'leaf') return `scope: leaf (${files.length} files)`;
  if (kind === 'related') return `scope: related (${files.length} files in ${packages.join(', ')})`;
  if (kind === 'packages') return `scope: packages (${packages.join(', ')})`;
  return `scope: full (${reason})`;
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

/**
 * Everything whose change must discard the per-worktree lint and test type-check caches (dist/cache): the configs, the
 * lockfile, and the root and package tsconfig and package.json files, which the test type check reads. Measured (cold / unchanged / one-file edit): the former single `typecheck:tests` 20.1 / 3.7 / 4.6 s for a web leaf, but 19.3 s for
 * a contract edit, whose dependents all re-check; `lint:paths packages/web` 13.5 / 1.0 / 3.9 s (reports/per-worktree-check-caches-cache-timing-measurements.md).
 */
const TOOLCHAIN_FILES = ['package.json', 'package-lock.json', 'node_modules/typescript-native/package.json', '.oxlintrc.json', 'tsconfig.json', 'tsconfig.base.json', 'tsconfig.test.node.json',
  'tsconfig.test.web.json',
  ...SCOPE_PACKAGES.flatMap((pkg) => [`packages/${pkg}/package.json`, `packages/${pkg}/tsconfig.json`])];

/**
 * A key over the toolchain: Node version plus the content of the lockfile and configs. A lockfile change must drop the caches; a missing file hashes as absent.
 */
export function toolchainKey(nodeVersion, read) {
  const hash = createHash('sha256').update(nodeVersion);
  for (const file of TOOLCHAIN_FILES) {
    let text = '<absent>';
    try {
      text = read(file);
    } catch {
      // absent file: the key still differs from a run where it exists
    }
    hash.update(`\0${file}\0${text}`);
  }
  return hash.digest('hex');
}

/** True when the caches stored under `storedKey` must be removed before this run. */
export const cacheIsStale = (storedKey, currentKey) => storedKey !== currentKey;
