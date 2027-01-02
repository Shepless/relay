// The server, the worker daemon and the project engine as three real processes, killed at each hand-over point. The
// next engine recovers as `main.ts` does, and the step is run again unless it was recorded as done, even when its returned work
// has already landed: the work must be accepted once, leaving git and the job's state clean.
import { WORKER_AGENT_FILES, WORKER_CHECK_FILES } from '@relay-v3/contract';
import { openProjectDatabase, writeProjectChecks } from '@relay-v3/storage';
import { build } from 'esbuild';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { copyFileSync, existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, expect, test, vi } from 'vitest';
import { commit, sh, tempRepo, testWorktrees } from '../_helpers/git';
import { savePairing } from '../../src/worker/credential';
import { addSlice, testProject } from '../_helpers/pipeline';
import { AGENT, SERVER } from '../_helpers/remote';

/** A project engine started as `main.ts` starts one: it recovers, then runs the one step it was asked for. */
const ENGINE = `
  import { BlobStore, openProjectDatabase } from '@relay-v3/storage';
  import { randomUUID } from 'node:crypto';
  import { join } from 'node:path';
  import { testWorktrees } from '../_helpers/git';
  import { subscription } from '../_helpers/routing';
  import { ToolServer } from '../../src/tools/server';
  import { liveAdapters } from '../../src/pipeline/adapters';
  import { PipelineCoordinator } from '../../src/pipeline/coordinator';
  import { workflow } from '../_helpers/pipeline';
  import { createRemoteJobs } from '../../src/pipeline/remote-jobs';
  import { RuntimeStore } from '../../src/pipeline/runtime';
  const { dir, repo, jobsDir, runId, workerId, step: type, brief, attempt } = JSON.parse(process.argv[2]);
  const conn = openProjectDatabase(join(dir, 'project.db'));
  const blobs = new BlobStore(join(dir, 'blobs'));
  const worktrees = testWorktrees(conn, dir, repo);
  const remoteJobs = createRemoteJobs({ repoDir: repo, jobsDir, send: (message) => { if (process.connected) process.send(message); } });
  // as when the server goes: the engine stops what it is doing, then exits
  const stopping = new AbortController();
  process.on('disconnect', () => stopping.abort());
  process.on('message', (message) => remoteJobs.receive(message));
  const snapshots = () => ({
    workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog: [{ runner: 'claude', model: 'opus', available: true }] },
    quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null,
  });
  const adapters = liveAdapters({
    conn, blobs, worktrees, remoteJobs, snapshots, recordsDir: join(dir, 'records'), now: Date.now,
    leases: {
      requestLease: async (_kind, _id, _signal, remote) => (remote ? { granted: true, leaseId: 'remote', workerId, cancelled: new AbortController().signal } : { granted: true, leaseId: 'local' }),
      renewLease: async () => 'granted',
      releaseLease: () => undefined,
    },
    deployment: async () => ({ integrationKey: 'relay', mode: 'none' }),
    tools: { server: new ToolServer({}), url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    spawn: () => { throw new Error('This turn was run on this computer'); },
  });
  const pipeline = new PipelineCoordinator({ conn, blobs, worktrees, snapshots, remoteJobsDir: jobsDir, ...adapters });
  const run = async () => {
    await pipeline.recover();
    if (!type) return 'recovered';
    const dispatchId = randomUUID();
    conn.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 1, 1)").run(dispatchId, runId, type, type, attempt);
    // as the runner ends it: stopped, it is interrupted at once and whatever it still brings back is not recorded
    const end = (outcome) => new RuntimeStore(conn).endDispatches([dispatchId], outcome, '', 1);
    stopping.signal.addEventListener('abort', () => end('interrupted'));
    const step = workflow('feature').steps.find((each) => each.step_type === type);
    const result = await adapters.steps[type].run({
      sliceId: 's1', runId, dispatchId, step: { ...step, brief, models: step.models }, attempt, triedRoutes: [], failedRoutes: [],
      mergeQueueSeq: null, lostWorker: false, decisions: [], signal: stopping.signal, heartbeat: () => undefined, routed: () => undefined,
    });
    end(result.outcome === 'requeue' ? 'interrupted' : result.outcome);
    return result.outcome;
  };
  run().catch((error) => error.message).then((outcome) => {
    conn.db.close();
    if (process.connected) process.send({ outcome }, () => process.exit());
    else process.exit();
  });
`;

/** Holds a `git update-ref` of a branch while armed: an adoption whose files have moved and whose branch has not. */
const GIT = (git: string): string => `#!/bin/sh
case " $* " in *" update-ref refs/heads/"*)
  if rm "$TRAP/arm" 2>/dev/null; then : > "$TRAP/reached"; while [ -d "$TRAP" ] && [ ! -e "$TRAP/release" ]; do sleep 0.02; done; fi;;
esac
exec ${git} "$@"
`;

const WORKER = `
import { runWorker } from './daemon.mjs';
runWorker(['run'], {
  home: process.env.RELAY_WORKER_HOME, stdin: process.stdin, out: () => undefined, signal: new AbortController().signal,
  probe: async () => ({ os: 'linux', arch: 'x64', cpuCores: 2, memoryMb: 4000, tools: [], browser: { ready: false }, webgl: { ready: false } }),
});
`;

const root = mkdtempSync(join(tmpdir(), 'relay-remote-faults-'));
const jobsDir = join(root, 'jobs');
const workerId = randomUUID();
const template = join(root, 'template.db');
let server: ChildProcess;
let worker: ChildProcess;
let engine: ChildProcess | undefined;

/** The first message from `child` that has `key`. */
const said = (child: ChildProcess, key: string) => new Promise<Record<string, unknown>>((resolve) => {
  const hear = (message: unknown): void => {
    if (!Object.hasOwn(message as object, key)) return;
    child.off('message', hear);
    resolve(message as Record<string, unknown>);
  };
  child.on('message', hear);
});

const alive = (child: ChildProcess): boolean => child.exitCode === null && child.signalCode === null;

async function kill(child: ChildProcess): Promise<void> {
  if (!alive(child)) return;
  const gone = new Promise((resolve) => child.once('exit', resolve));
  // an engine leads a group of its own, so what it started goes too, as its service manager would see to
  if (child === engine) process.kill(-child.pid!, 'SIGKILL');
  else child.kill('SIGKILL');
  await gone;
}

/** Starts a server and a worker joined to it, in place of whichever pair is left. */
async function startHosts(): Promise<void> {
  if (worker) await kill(worker);
  if (server) await kill(server);
  server = fork(join(root, 'server.mjs'), [workerId, 'secret', jobsDir], { execArgv: [] });
  server.on('message', (message: { type?: string }) => {
    if (message.type === 'worker.job' && engine?.connected) engine.send(message);
  });
  const { port } = await said(server, 'port');
  await savePairing(join(root, 'home'), { workerId, credential: 'secret', server: `http://127.0.0.1:${String(port)}` } as Parameters<typeof savePairing>[1]);
  const online = said(server, 'online');
  const env = { ...process.env, RELAY_WORKER_HOME: join(root, 'home'), PATH: `${join(root, 'bin')}${delimiter}${process.env['PATH'] ?? ''}` };
  worker = fork(join(root, 'worker.mjs'), [], { execArgv: [], silent: true, env });
  await online;
}

beforeAll(async () => {
  const shared = { platform: 'node', format: 'esm', bundle: true, logLevel: 'silent' } as const;
  const bundle = (name: string, contents: string, resolveDir: string) =>
    build({ ...shared, outfile: join(root, `${name}.mjs`), stdin: { contents, resolveDir: join(import.meta.dirname, resolveDir) } });
  await Promise.all([
    bundle('server', SERVER, '../../../server/src'),
    // beside the program, not as it: it then takes a probe that does not spend seconds asking this machine what it has
    build({ ...shared, outfile: join(root, 'daemon.mjs'), entryPoints: [join(import.meta.dirname, '../../src/worker/main.ts')] }),
    bundle('engine', ENGINE, '.'),
  ]);
  writeFileSync(join(root, 'worker.mjs'), WORKER);
  mkdirSync(join(root, 'bin'));
  mkdirSync(join(root, 'shim'));
  writeFileSync(join(root, 'bin/claude-agent-acp'), AGENT, { mode: 0o755 });
  writeFileSync(join(root, 'shim/git'), GIT(sh(root, '--exec-path') + '/git'), { mode: 0o755 });
  const seed = testProject(template);
  addSlice(seed, 's1', 'active');
  seed.db.exec(`UPDATE slices SET spec_markdown = 'Build the thing.';
    INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES ('s1', 1, 'tests', 'Pass', 'tests', 0)`);
  seed.db.close();
  await startHosts();
}, 60_000);

afterAll(async () => {
  for (const child of [engine, worker, server]) if (child) await kill(child);
  rmSync(root, { recursive: true, force: true });
});

type Step = 'agent' | 'merge';
type Victim = 'worker' | 'engine' | 'server';

interface Point {
  readonly name: string;
  readonly step: Step;
  /** What holds the step at this point: the check, the AI tool, the server's file transfer or git moving the branch. */
  readonly trap: 'check' | 'turn' | 'adoption' | { readonly stall: string };
  /** Whether main moves on before the merge, so the merge rebases and re-tests rather than checking the build as it is. */
  readonly mainMoved?: true;
  /** Who is killed here: only those whose death leaves something no other case does. */
  readonly victims: readonly Victim[];
}

const POINTS: readonly Point[] = [
  { name: 'mid-transfer to the worker', step: 'merge', trap: { stall: `GET ${WORKER_CHECK_FILES.bundle}` }, victims: ['server'] },
  { name: 'mid-check', step: 'merge', trap: 'check', victims: ['worker'] },
  { name: 'mid-turn', step: 'agent', trap: 'turn', victims: ['worker', 'server'] },
  { name: 'mid-transfer back', step: 'agent', trap: { stall: `PUT ${WORKER_AGENT_FILES.result}` }, victims: ['worker', 'engine'] },
  { name: 'mid-adoption', step: 'agent', trap: 'adoption', victims: ['worker', 'engine'] },
  { name: 'mid-retest', step: 'merge', trap: 'check', mainMoved: true, victims: ['engine', 'server'] },
];
const CASES = POINTS.flatMap((point) => point.victims.map((victim) => ({ ...point, victim })));

/** A slice with a committed build, its main branch moved on when it is to be merged, and a trap for one hand-over. */
function project({ trap, mainMoved }: Point) {
  const { repo, root: dir, cleanup } = tempRepo();
  const held = join(dir, 'trap');
  const runId = randomUUID();
  mkdirSync(held);
  copyFileSync(template, join(dir, 'project.db'));
  const conn = openProjectDatabase(join(dir, 'project.db'));
  conn.prepare("INSERT INTO runs (id, slice_id, objective, workflow_slug, workflow_kind, pipeline_json, state, created_at, updated_at) VALUES (?, 's1', 'Build', 'feature', 'delivery', '{\"usesWorktree\":true,\"steps\":[]}', 'active', 1, 1)").run(runId);
  const check = 'test "$(cat change.txt)" = slice' + (trap === 'check'
    ? ` && if rm '${held}/arm' 2>/dev/null; then : > '${held}/reached'; while [ -d '${held}' ] && [ ! -e '${held}/release' ]; do sleep 0.02; done; fi` : '');
  conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command: check }]));
  const ready = testWorktrees(conn, dir, repo).createBuild(runId, 'slice').then((worktree) => {
    commit(worktree.path, { 'change.txt': 'slice' });
    if (mainMoved) commit(repo, { 'other.txt': 'main moved' });
    return { path: worktree.path, head: sh(worktree.path, 'rev-parse', 'HEAD') };
  });
  return { repo, dir, held, runId, conn, ready, cleanup: () => { conn.db.close(); cleanup(); } };
}

/** Starts an engine on the project; `ended` resolves with the step's outcome, undefined when the engine died without one. */
function startEngine({ dir, repo, runId, held }: ReturnType<typeof project>, step: Step | undefined, brief: string, attempt: number) {
  const env = { ...process.env, TRAP: held, PATH: `${join(root, 'shim')}${delimiter}${process.env['PATH'] ?? ''}` };
  const child = fork(join(root, 'engine.mjs'), [JSON.stringify({ dir, repo, jobsDir, runId, workerId, step, brief, attempt })], { execArgv: [], env, detached: true });
  engine = child;
  let outcome: string | undefined;
  child.on('message', (message: { type?: string; outcome?: string }) => {
    if (message.type === 'worker.job') { if (server.connected) server.send(message); }
    else outcome = message.outcome;
  });
  const ended = new Promise<string | undefined>((resolve) => child.once('exit', () => {
    if (server.connected) server.send({ leaseEnded: 'remote' });
    resolve(outcome);
  }));
  return { child, ended };
}

type Project = ReturnType<typeof project>;

/** Resolves once the step is held at its hand-over point. */
async function held({ held: trap }: Project, at: Point['trap']): Promise<unknown> {
  if (typeof at === 'string') {
    return vi.waitFor(() => expect(existsSync(join(trap, 'reached'))).toBe(true), { timeout: 10_000, interval: 10 });
  }
  let stalled = false;
  void said(server, 'stalled').then(() => { stalled = true; });
  server.send(at);
  return vi.waitFor(() => expect(stalled).toBe(true), { timeout: 10_000, interval: 10 });
}

/** Kills `victim` under the running engine; a server's going is what the engine sees as its channel closing. */
async function strike(victim: Victim, running: ChildProcess): Promise<void> {
  if (victim === 'engine') return kill(running);
  if (victim === 'worker') return kill(worker);
  await kill(server);
  running.disconnect();
}

/** What the slice's database says became of an attempt: null while it is still open, as a killed engine leaves it. */
const recorded = ({ conn }: Project, attempt: number): unknown =>
  (conn.prepare('SELECT outcome FROM step_dispatches WHERE attempt = ?').get(attempt) as { outcome: unknown }).outcome;

/** One accepted result: the step's commit or passed check once, with git and the job's state clean. */
function expectAcceptedOnce({ repo, conn }: Project, step: Step, path: string, head: string): void {
  expect(conn.prepare('SELECT count(*) AS n FROM step_dispatches WHERE ended_at IS NULL').get()).toEqual({ n: 0 });
  expect(conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE outcome = 'succeeded'").get()).toEqual({ n: 1 });
  expect(existsSync(jobsDir) ? readdirSync(jobsDir) : []).toEqual([]);
  expect(sh(repo, 'for-each-ref', 'refs/relay')).toBe('');
  expect(sh(repo, 'status', '--porcelain', '--untracked-files=no')).toBe('');
  if (step === 'merge') {
    expect(sh(repo, 'log', '--format=%H', 'main', '--', 'change.txt').split('\n')).toHaveLength(1);
  } else {
    expect(sh(path, 'status', '--porcelain')).toBe('');
    expect(sh(path, 'rev-list', '--count', `${head}..HEAD`)).toBe(step === 'agent' ? '1' : '0');
  }
  if (step === 'agent') return;
  expect(conn.prepare("SELECT count(*) AS n FROM check_runs WHERE outcome = 'passed'").get()).toEqual({ n: 1 });
  expect(conn.prepare('SELECT met FROM acceptance_checks').get()).toEqual({ met: 1 });
}

test.each(CASES)('the $victim killed $name leaves one accepted result and a clean project', async (at) => {
  const slice = project(at);
  try {
    const { path, head } = await slice.ready;
    const brief = at.trap === 'turn' ? `[write] [hold:${Buffer.from(slice.held).toString('base64url')}]` : '[write]';
    if (typeof at.trap === 'string') writeFileSync(join(slice.held, 'arm'), '');
    const reached = held(slice, at.trap);
    const first = startEngine(slice, at.step, brief, 1);
    await reached;
    await strike(at.victim, first.child);
    writeFileSync(join(slice.held, 'release'), ''); // a held check or git goes on; one whose engine is gone has nothing left to tell
    await first.ended;
    if (at.victim !== 'engine') {
      expect(first.child.exitCode).toBe(0);
      await startHosts();
    }

    // without its worker a check finishes on this computer, and work already back still lands; any other death leaves the step unfinished
    const done = at.victim === 'worker' && (at.step !== 'agent' || at.trap === 'adoption');
    expect(recorded(slice, 1)).toBe(done ? 'succeeded' : at.victim === 'engine' ? null : 'interrupted');
    // an unfinished step is asked for again, even one whose returned work the recovery lands
    expect(await startEngine(slice, done ? undefined : at.step, brief, 2).ended).toBe(done ? 'recovered' : 'succeeded');
    expectAcceptedOnce(slice, at.step, path, head);
  } finally {
    if (engine) await kill(engine);
    slice.cleanup(); // a check, git or turn still held lets go once its trap is gone
  }
}, 30_000);
