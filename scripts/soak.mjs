#!/usr/bin/env node
/**
 * Multi-project soak (roadmap M7/03a).
 *
 *   node relay-v3/scripts/soak.mjs [--projects 6] [--rounds 2] [--from <a v3 project.db to start each project from>]
 *     [--scratch <folder to work in; the disk under test, the system temp folder by default>]
 *
 * Bundles the real engine and storage code (the `WorkflowRunner`, `ReleaseRunner`, ModelRouter, migrations and the
 * updater's backup) with esbuild, then drives every project in its own engine process: one milestone per round with a
 * slice of each of the 4 slice kinds, all running at once, every model step routed with its first subscription at the
 * 80% spill watermark, and the milestone released through its gate. Each project's first process is SIGKILLed
 * mid-build, mid-merge or mid-release (in turn); a second process restarts it as the engine does
 * (`reconcileAfterRestart`) and finishes the work. The soak then checks every database (`integrity_check`,
 * `foreign_key_check`), looks for stuck slices and dispatches left open, backs the home up, drills and restores the
 * backup, and pools every finishing engine's event-loop lag (`monitorEventLoopDelay`) into one p99. Exits 1 on any
 * problem.
 */
import { spawn } from 'node:child_process';
import { copyFileSync, mkdirSync, mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { createInterface } from 'node:readline';
import { DatabaseSync } from 'node:sqlite';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { monitorEventLoopDelay } from 'node:perf_hooks';
import { parseArgs } from 'node:util';

const SELF = fileURLToPath(import.meta.url);
const ROOT = join(dirname(SELF), '..');

/** Where each project's first engine is killed, in turn: a dispatch that never answers, so the kill lands mid-step. */
const CRASH_POINTS = ['build', 'merge', 'release'];
/** A spill watermark of 80%: the first slot of every model step sits on it, so each one spills to the next. */
const SPILL_PERCENT = 80;
/** The runner of the second slot, where a spilled step lands. */
const GPT_RUNNER = 'codex';
const LAG_P99_BUDGET_MS = 25;
/** Runner turns one slice may take before it counts as stuck. */
const TURN_LIMIT = 10_000;

/** The real code the soak drives, re-exported for one esbuild bundle. */
const KIT = `
export { DEFAULT_WORKFLOW_TEMPLATES, isModelStepType, SLICE_KINDS } from '@relay-v3/contract';
export { openProjectDatabase } from '@relay-v3/storage';
export { reconcileAfterRestart, ReleaseRunner, ReleaseStore, routeStep, WorkflowRunner } from '@relay-v3/engine';
export { GPT, host, OPUS } from './packages/engine/tests/_helpers/routing.ts';
export { backupRelay, drillBackup, restoreDatabases } from './packages/server/src/updater/backup.ts';
`;

/** Bundles the kit into `dir` and returns its path. */
async function bundleKit(dir) {
  const { build } = await import('esbuild');
  const outfile = join(dir, 'soak-kit.mjs');
  await build({
    stdin: { contents: KIT, resolveDir: ROOT, loader: 'ts', sourcefile: 'soak-kit.ts' },
    outfile, bundle: true, platform: 'node', format: 'esm', target: 'node22', logLevel: 'warning',
    // Bundled CommonJS dependencies may call `require`; give the ES module one.
    banner: { js: "import { createRequire as soakRequire } from 'node:module'; const require = soakRequire(import.meta.url);" },
  });
  return outfile;
}

const loadKit = (path) => import(pathToFileURL(path).href);
const nextTurn = () => new Promise((resolve) => setImmediate(resolve));
/** How far apart, in ms, the runners' answers arrive (a real runner answers in minutes). */
const ANSWER_SPREAD_MS = 20;
let answers = 0;
/** An answer that arrives later over the runner's pipe: the slices running at once answer on different turns. */
const later = (value) => new Promise((resolve) => setTimeout(() => resolve(value), 1 + (answers++ % ANSWER_SPREAD_MS)));
/** A lag histogram as plain data: its sample count, and each percentile it records with the delay at it, in ms. */
const lagOf = (histogram) => ({ count: histogram.count, percentiles: [...histogram.percentiles].map(([p, ns]) => [p, ns / 1e6]) });

/**
 * The p99 of several processes' lag, pooled by their sample counts: the least delay at or under which 99% of all
 * samples fall; null when no process recorded a sample.
 */
function pooledP99(lags) {
  const total = lags.reduce((sum, lag) => sum + lag.count, 0);
  if (total === 0) return null;
  const under = (lag, ms) => Math.max(0, ...lag.percentiles.filter(([, at]) => at <= ms).map(([p]) => p));
  const share = (ms) => lags.reduce((sum, lag) => sum + lag.count * under(lag, ms), 0) / total;
  const delays = [...new Set(lags.flatMap((lag) => lag.percentiles.map(([, ms]) => ms)))].sort((a, b) => a - b);
  const p99 = delays.find((ms) => share(ms) >= 99) ?? delays.at(-1) ?? 0;
  return Math.round(p99 * 100) / 100;
}

// ---------------------------------------------------------------- one engine process, on one project

const milestoneOf = (round) => `soak-r${round}`;
const sliceOf = (round, kind) => `${milestoneOf(round)}-${kind}`;

/**
 * Sets the project to release each milestone by itself, and adds each round's milestone and a queued slice of each kind,
 * once: a restarted engine finds them already there.
 */
function seed(conn, kinds, rounds, at) {
  const milestone = conn.prepare(`INSERT OR IGNORE INTO milestones (id, title, position, created_at, updated_at)
    VALUES (?, ?, (SELECT coalesce(max(position), 0) + 1 FROM milestones), ?, ?)`);
  const slice = conn.prepare(`INSERT OR IGNORE INTO slices (id, milestone_id, title, position, slice_kind, state, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?, 'queued', ?, ?)`);
  conn.transaction(() => {
    // Each round's milestone releases itself once its last slice completes: the soak never cuts trains by hand.
    conn.prepare(`UPDATE project_settings SET release_policy = 'auto_on_milestone' WHERE id = 1`).run();
    for (let round = 1; round <= rounds; round += 1) {
      milestone.run(milestoneOf(round), `Soak round ${round}`, at, at);
      kinds.forEach((kind, index) => slice.run(sliceOf(round, kind), milestoneOf(round), `Soak ${kind}`, index + 1, kind, at, at));
    }
  });
}

/** Built-in workflow `slug` with two slots on every model step: the first at the spill watermark, the second empty. */
function flowOf(kit, slug) {
  const template = kit.DEFAULT_WORKFLOW_TEMPLATES[slug];
  return { ...template, id: `wf-${slug}`, steps: template.steps.map((step) => ({ ...step, models: kit.isModelStepType(step.step_type) ? [kit.OPUS, kit.GPT] : [] })) };
}

/**
 * The step adapters: each model step is routed by the real ModelRouter, and the crash point's dispatch never answers
 * (the process prints `reached` for the soak to kill it).
 */
function stepAdapters(kit, crash) {
  const availability = kit.host([kit.OPUS, kit.GPT], { claude: SPILL_PERCENT });
  const atCrash = (context) =>
    (crash === 'build' && context.step.step_name === 'build' && context.sliceId.endsWith('-docs')) ||
    (crash === 'merge' && context.step.step_name === 'merge' && context.sliceId.endsWith('-bugfix'));
  const run = (context) => {
    if (atCrash(context)) return reach();
    if (context.step.models.length === 0) return later({ outcome: 'succeeded' }); // a test or merge step runs no model
    const routed = kit.routeStep({ workflowSlug: 'soak', step: context.step, tried: context.triedRoutes, builtOn: null }, availability);
    if (routed.kind !== 'dispatch') return later({ outcome: 'failed', summary: routed.hold.reason });
    const review = context.step.step_type === 'review' ? { verdict: 'approve', summary: 'Approved' } : {};
    return later({ outcome: 'succeeded', route: routed.route, ...review });
  };
  const adapter = { run };
  return { agent: adapter, command: adapter, review: adapter, repair: adapter, merge: adapter };
}

/** Tells the soak the crash point is reached, and never answers. */
function reach() {
  process.stdout.write('reached\n');
  setInterval(() => {}, 60_000); // an engine stays up while a step runs, until it is killed
  return new Promise(() => {});
}

/**
 * The slices of one round, each waiting its turn in the merge queue until another moves on (it runs on or leaves):
 * a waiting slice sleeps rather than spinning. When every slice still running waits, none can move on, so each is
 * told to stop (and is reported stuck).
 */
function turnTaking() {
  let running = 0;
  let waiters = [];
  const wakeAll = (canMove) => {
    const woken = waiters;
    waiters = [];
    for (const wake of woken) wake(canMove);
  };
  return {
    enter: () => { running += 1; },
    leave: () => { running -= 1; wakeAll(true); },
    moved: () => wakeAll(true),
    /** Resolves true when another slice has moved on, false when none can. */
    wait: () => {
      if (waiters.length + 1 >= running) {
        wakeAll(false);
        return Promise.resolve(false);
      }
      return new Promise((resolve) => waiters.push(resolve));
    },
  };
}

const sleepUntil = (at) => new Promise((resolve) => setTimeout(resolve, Math.max(0, at - Date.now())));

/** Runs one slice until it is completed (or released), held, out of turns, or waits on a queue that cannot move. */
async function finishSlice(kit, conn, runner, turns, sliceId, slug) {
  const stateOf = () => conn.prepare('SELECT state FROM slices WHERE id = ?').get(sliceId).state;
  if (stateOf() === 'queued') runner.start(sliceId, flowOf(kit, slug));
  turns.enter();
  try {
    for (let turn = 0; turn < TURN_LIMIT && stateOf() === 'active'; turn += 1) {
      const result = await runner.run(sliceId);
      if (result.status === 'held') return;
      if (result.status !== 'waiting') turns.moved();
      else if (result.until !== null) await sleepUntil(result.until);
      else if (!(await turns.wait())) return;
    }
  } finally {
    turns.leave();
  }
}

/** Releases the round's milestone through its gate, once every slice in it is completed. */
async function finishRelease(kit, conn, releases, round) {
  const store = new kit.ReleaseStore(conn);
  const milestone = milestoneOf(round);
  const releaseId = conn.transaction(() => store.sync(sliceOf(round, kit.SLICE_KINDS.at(-1)), 'git-tag', Date.now())) ?? store.openFor(milestone);
  if (releaseId === null) return;
  releases.start(releaseId, flowOf(kit, 'release'));
  for (let turn = 0; turn < TURN_LIMIT; turn += 1) {
    const { status } = await releases.run(releaseId);
    if (status !== 'waiting') return;
    if (store.load(releaseId).state === 'awaiting_gate') releases.decide(milestone, 'go');
    else await nextTurn();
  }
}

/** The release adapters: the `verify` check is the release crash point. */
function releaseAdapters(crash) {
  return {
    notes: () => later({ notes: 'Soak release', version: 'v1.0.0' }),
    check: (context) => (crash === 'release' && context.step.step_name === 'verify' ? reach() : later(undefined)),
    publish: { publish: ({ version }) => later({ version, commitId: null }) },
  };
}

/** One engine process: restarts the project as the engine does, then drives every round to released. */
async function engine({ kit: kitPath, db, crash, rounds }) {
  const kit = await loadKit(kitPath);
  const conn = kit.openProjectDatabase(db);
  seed(conn, kit.SLICE_KINDS, rounds, Date.now());
  kit.reconcileAfterRestart(conn, Date.now());
  const lag = monitorEventLoopDelay({ resolution: 1 });
  lag.enable();
  const replanStep = flowOf(kit, 'architecture').steps[0];
  const runner = new kit.WorkflowRunner({ conn, adapters: stepAdapters(kit, crash), replanStep, now: Date.now });
  const releases = new kit.ReleaseRunner({ conn, adapters: releaseAdapters(crash), now: Date.now });
  for (let round = 1; round <= rounds; round += 1) {
    const turns = turnTaking();
    await Promise.all(kit.SLICE_KINDS.map((kind) => finishSlice(kit, conn, runner, turns, sliceOf(round, kind), kind)));
    await finishRelease(kit, conn, releases, round);
  }
  lag.disable();
  conn.db.close();
  process.stdout.write(`${JSON.stringify({ lag: lagOf(lag) })}\n`);
}

// ---------------------------------------------------------------- the soak, over every project

/**
 * Runs one engine process on `db`, killing it with SIGKILL as soon as it reaches its crash point. Resolves with
 * whether it reached it, and the summary it printed when it finished instead.
 */
function runEngine(args) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--disable-warning=ExperimentalWarning', SELF, '--engine', JSON.stringify(args)], { stdio: ['ignore', 'pipe', 'inherit'] });
    let reached = false;
    let summary = null;
    createInterface({ input: child.stdout }).on('line', (line) => {
      if (line === 'reached' && !reached) {
        reached = true;
        child.kill('SIGKILL');
      } else if (line.startsWith('{')) summary = JSON.parse(line);
    });
    child.on('error', reject);
    child.on('close', (code, signal) => {
      if (reached && signal === 'SIGKILL') resolve({ reached, summary: null });
      else if (code === 0 && summary) resolve({ reached, summary });
      else reject(new Error(`engine on ${args.db} exited with ${signal ?? code}`));
    });
  });
}

/** What SQLite and the pipeline tables say about one project database. */
function inspect(path) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const integrity = db.prepare('PRAGMA integrity_check').all().map((row) => String(Object.values(row)[0])).join('; ');
    const fkRows = db.prepare('PRAGMA foreign_key_check').all().length;
    const stuck = db.prepare(`SELECT id, state, hold_code AS hold FROM slices WHERE milestone_id LIKE 'soak-%'
      AND (state <> 'released' OR hold_code IS NOT NULL) ORDER BY id`).all().map((row) => ({ ...row }));
    // Only the soak's own dispatches (of its slices' and releases' runs), never ones a --from database already held.
    // A model step routed past its first slot (Claude, at the watermark) ran on the second (Codex).
    const { open, interrupted, dispatched, spilled } = db.prepare(`SELECT count(*) FILTER (WHERE d.ended_at IS NULL) AS open,
      count(*) FILTER (WHERE d.outcome = 'interrupted') AS interrupted, count(*) FILTER (WHERE d.outcome = 'succeeded') AS dispatched,
      count(*) FILTER (WHERE d.outcome = 'succeeded' AND d.runner_kind = '${GPT_RUNNER}') AS spilled
      FROM step_dispatches d JOIN runs r ON r.id = d.run_id
      LEFT JOIN slices s ON s.id = r.slice_id LEFT JOIN releases rel ON rel.id = r.release_id
      WHERE coalesce(s.milestone_id, rel.milestone_id) LIKE 'soak-%'`).get();
    const states = db.prepare(`SELECT slice_kind AS kind, state, count(*) AS n FROM slices WHERE milestone_id LIKE 'soak-%'
      GROUP BY slice_kind, state ORDER BY slice_kind, state`).all().map((row) => ({ ...row }));
    return { integrity, fkRows, stuck, openDispatches: open, interrupted, dispatched, spilled, states };
  } finally {
    db.close();
  }
}

/** One project: crashed at `crash` by its first engine, then finished by a restarted one. */
async function soakProject(kitPath, home, id, crash, rounds, from) {
  const folder = join(home, 'projects', id);
  mkdirSync(folder, { recursive: true });
  const db = join(folder, 'project.db');
  if (from) copyFileSync(from, db);
  const crashed = await runEngine({ kit: kitPath, db, crash, rounds });
  const { summary } = await runEngine({ kit: kitPath, db, crash: null, rounds });
  return { id, crash, reached: crashed.reached, ...summary, ...inspect(db) };
}

/** Backs `home` up with the updater's own backup, drills it, and restores it into a fresh home with the same rows. */
async function backupDrill(kit, dir, home, ids) {
  const backup = await kit.backupRelay(home, join(dir, 'backups'), 1);
  const drill = await kit.drillBackup(backup.path, dir);
  const restored = join(dir, 'restored');
  for (const id of ids) mkdirSync(join(restored, 'projects', id), { recursive: true });
  const databases = await kit.restoreDatabases(backup.path, restored);
  const same = ids.every((id) => {
    const states = (root) => JSON.stringify(inspect(join(root, 'projects', id, 'project.db')).states);
    return states(home) === states(restored);
  });
  return { databases, faults: drill.faults, restoredMatches: same };
}

/** Everything the soak found wrong, as plain lines; none when it passed. */
export function problemsOf(report, { lagBudget = true } = {}) {
  const problems = [];
  for (const project of report.projects) {
    const at = `${project.id} (crash ${project.crash})`;
    if (!project.reached) problems.push(`${at}: the engine never reached its crash point`);
    else if (project.interrupted === 0) problems.push(`${at}: the restart ended no dispatch as interrupted`);
    if (project.integrity !== 'ok') problems.push(`${at}: integrity_check: ${project.integrity}`);
    if (project.fkRows > 0) problems.push(`${at}: foreign_key_check: ${project.fkRows} rows`);
    for (const slice of project.stuck) problems.push(`${at}: slice ${slice.id} stuck ${slice.state}${slice.hold ? ` (${slice.hold})` : ''}`);
    if (project.openDispatches > 0) problems.push(`${at}: ${project.openDispatches} dispatches left open`);
    if (project.spilled === 0) problems.push(`${at}: no step spilled past the ${SPILL_PERCENT}% watermark`);
    const kinds = new Set(project.states.filter((row) => row.state === 'released').map((row) => row.kind));
    for (const kind of report.kinds) if (!kinds.has(kind)) problems.push(`${at}: no ${kind} slice released`);
  }
  for (const fault of report.backup.faults) problems.push(`backup ${fault.db}: ${fault.problem}`);
  // global.db and each project's
  const expected = report.projects.length + 1;
  if (report.backup.databases !== expected) problems.push(`backup restored ${report.backup.databases} of ${expected} databases`);
  if (!report.backup.restoredMatches) problems.push('the restored home differs from the live one');
  if (report.lagP99Ms === null) problems.push('no engine recorded an event-loop lag sample');
  else if (lagBudget && !(report.lagP99Ms < LAG_P99_BUDGET_MS)) problems.push(`event-loop lag p99 ${report.lagP99Ms} ms, over ${LAG_P99_BUDGET_MS} ms`);
  return problems;
}

/** Runs the soak in a new folder under `scratch` (removed after) and returns its report. */
export async function soak({ projects = 3, rounds = 1, from = null, scratch = tmpdir() } = {}) {
  const dir = mkdtempSync(join(scratch, 'relay-soak-'));
  try {
    const kitPath = await bundleKit(dir);
    const kit = await loadKit(kitPath);
    const home = join(dir, 'home');
    const ids = Array.from({ length: projects }, (_, n) => `p${n + 1}`);
    // the backup requires a `global.db`, as every Relay home has one
    mkdirSync(home);
    new DatabaseSync(join(home, 'global.db')).close();
    const results = await Promise.all(ids.map((id, n) => soakProject(kitPath, home, id, CRASH_POINTS[n % CRASH_POINTS.length], rounds, from)));
    const backup = await backupDrill(kit, dir, home, ids);
    const lagP99Ms = pooledP99(results.map((project) => project.lag));
    return { kinds: kit.SLICE_KINDS, projects: results.map(({ lag: _, ...project }) => project), backup, lagP99Ms };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

async function main(argv) {
  if (argv[0] === '--engine') return engine(JSON.parse(argv[1]));
  const options = { projects: { type: 'string', default: '6' }, rounds: { type: 'string', default: '2' }, from: { type: 'string' }, scratch: { type: 'string', default: tmpdir() } };
  const { values } = parseArgs({ args: argv, options });
  const started = performance.now();
  const report = await soak({ projects: Number(values.projects), rounds: Number(values.rounds), from: values.from ?? null, scratch: values.scratch });
  const problems = problemsOf(report);
  const seconds = ((performance.now() - started) / 1000).toFixed(1);
  const dispatched = report.projects.reduce((sum, project) => sum + project.dispatched, 0);
  console.log(`soak: ${report.projects.length} projects, ${dispatched} dispatches, lag p99 ${report.lagP99Ms} ms, in ${seconds}s`);
  for (const problem of problems) console.error(`  ${problem}`);
  process.exitCode = problems.length === 0 ? 0 : 1;
}

if (process.argv[1] === SELF) await main(process.argv.slice(2));
