import { SETUP_ENV, type DispatchId, type ServerToEngine } from '@relay-v3/contract';
import { BlobStore, EngineeringStandardsStore, OwnersStore, writeProjectChecks, writeSetup } from '@relay-v3/storage';
import { build } from 'esbuild';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, existsSync, lstatSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, expect, onTestFinished, test, vi } from 'vitest';
import { promptAssembler } from '../files/prompt';
import { GUIDE_INDEX, readGuide } from '../guardrails/guides';
import { commit, sh, tempRepo, testWorktrees } from '../git/fixture';
import { sliceCommitMessage } from '../git/merge-queue';
import { subscription } from '../routing/fixture';
import { ToolServer } from '../tools/server';
import { verdictTool } from '../tools/verdict';
import type { LeaseClient, RemoteAsk } from '../views/session';
import { savePairing, TOOLS_FOLDER } from '../worker/credential';
import { liveAdapters, runCheck } from './adapters';
import { addSlice, testProject, workflow } from './fixture';
import { checkGuardrails } from './project-check';
import { JobCaller } from './remote';
import { RuntimeStore, WORKER_LOST } from './runtime';
import { AGENT, SERVER } from './remote.fixture';
import { createRemoteJobs, type RemoteJobs } from './remote-jobs';

/** Runs on, even past its killed worker, until its folder is removed. */
const HANGS = ` && node -e "setInterval(() => require('node:fs').existsSync('change.txt') || process.exit(), 50)"`;

/** What a turn that runs on this computer fails with. */
const HERE = 'This turn was run on this computer';

const root = mkdtempSync(join(tmpdir(), 'relay-remote-check-'));
const jobsDir = join(root, 'jobs');
const workerId = randomUUID();
let server: ChildProcess;
let worker: ChildProcess;
let startWorker: () => Promise<void>;

/** Makes every folder under `dir` writable again, so it can be removed. */
function writable(dir: string): void {
  const info = lstatSync(dir, { throwIfNoEntry: false });
  if (!info?.isDirectory()) return;
  chmodSync(dir, info.mode | 0o700);
  for (const name of readdirSync(dir)) writable(join(dir, name));
}

/** The first message from the server that has `key`. */
const said = (key: string) => new Promise<Record<string, unknown>>((resolve) => {
  const hear = (message: unknown): void => {
    if (!Object.hasOwn(message as object, key)) return;
    server.off('message', hear);
    resolve(message as Record<string, unknown>);
  };
  server.on('message', hear);
});

beforeAll(async () => {
  const shared = { platform: 'node', format: 'esm', bundle: true, logLevel: 'silent' } as const;
  await Promise.all([
    build({ ...shared, outfile: join(root, 'server.mjs'), stdin: { contents: SERVER, resolveDir: join(import.meta.dirname, '../../../server/src') } }),
    build({ ...shared, outfile: join(root, 'worker.mjs'), entryPoints: [join(import.meta.dirname, '../worker/main.ts')] }),
  ]);
  server = fork(join(root, 'server.mjs'), [workerId, 'secret', jobsDir], { execArgv: [] });
  const { port } = await said('port');
  const home = join(root, 'home');
  await savePairing(home, { workerId, credential: 'secret', server: `http://127.0.0.1:${String(port)}` } as Parameters<typeof savePairing>[1]);
  const bin = join(root, 'bin');
  mkdirSync(bin);
  // Send the first prompt back in the worker's commit, alongside a deliberate ownership violation.
  const capture = `
require('node:readline').createInterface({ input: process.stdin }).on('line', (line) => {
  const { method, params } = JSON.parse(line);
  if (method !== 'session/prompt') return;
  const [{ text }] = params.prompt;
  if (text.includes('[capture]')) writeFileSync('built.txt', 'publish(' + JSON.stringify(text) + ')', { flag: 'wx' });
});`;
  writeFileSync(join(bin, 'claude-agent-acp'), AGENT + capture, { mode: 0o755 });
  // the worker user's own git settings, which would drop the build's file or fail its commit
  writeFileSync(join(root, 'ignored'), 'built.txt\n');
  writeFileSync(join(root, 'gitconfig'), `[core]\n\texcludesFile = ${join(root, 'ignored')}\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n`);
  const env: NodeJS.ProcessEnv = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), RELAY_WORKER_HOME: home, PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}` };
  // the test may itself run inside a prepared environment (as Relay's own checks do); the worker must not inherit its tools folder
  delete env[SETUP_ENV.toolsDir];
  startWorker = async () => {
    const online = said('online');
    worker = fork(join(root, 'worker.mjs'), ['run'], { execArgv: [], silent: true, env });
    await online;
  };
  await startWorker();
}, 60_000);
afterAll(() => {
  worker?.kill('SIGKILL');
  server?.kill('SIGKILL');
  const installed = existsSync(join(root, 'home', TOOLS_FOLDER));
  try {
    writable(root); // the cached project tools are read-only
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
  expect(installed, 'the test worker installed tools on this computer').toBe(false);
});

/**
 * A slice with a committed build, whose check passes only on a worker given exactly the Setup's local files. `needsMachine`: the
 * project asks for a machine this computer is not, so its local leases are refused. `tools`: the text of the project's setup script.
 */
async function slice({ needsMachine = false, tools }: { needsMachine?: boolean; tools?: string } = {}) {
  const { repo, root: dir, cleanup } = tempRepo();
  const conn = testProject();
  const [runId, dispatchId] = [randomUUID(), randomUUID()];
  addSlice(conn, 's1', 'active');
  conn.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, 's1', 'Check', '[]', 'active', 1, 1)").run(runId);
  conn.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES (?, ?, 'merge', 'merge', 'running', ?, ?)")
    .run(dispatchId, runId, Date.now(), Date.now());
  conn.db.exec("INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES ('s1', 1, 'tests', 'Pass', 'tests', 0)");
  if (needsMachine || tools !== undefined) {
    // Tools and placement both come from the saved Setup; the repo holds only the script its command runs.
    conn.transaction(() => writeSetup(conn, { machine: { command: tools === undefined ? 'true' : 'sh tools.sh', path: tools === undefined ? [] : ['bin'], os: [process.platform as 'linux'] } }));
    if (tools !== undefined) commit(repo, { 'tools.sh': tools }, 'declare tools');
  }
  const worktrees = testWorktrees(conn, dir, repo, {}, join(dir, 'environments'));
  const worktree = await worktrees.createBuild(runId, 'slice');
  const prepared = vi.spyOn(worktrees, 'toolsEnv');
  commit(worktree.path, { 'change.txt': 'slice' });
  writeFileSync(join(repo, '.env'), 'copied');
  mkdirSync(join(repo, 'config'), { recursive: true });
  writeFileSync(join(repo, 'config/run'), '#!/bin/sh\necho remote\n');
  chmodSync(join(repo, 'config/run'), 0o755);
  symlinkSync('../.env', join(repo, 'config/linked'));
  conn.transaction(() => writeSetup(conn, { localFiles: ['.env', 'config/run', 'config/linked'] }));

  const asked: RemoteAsk[] = [];
  const released: string[] = [];
  const lost = new AbortController();
  let held = 0;
  const leases: LeaseClient = {
    async requestLease(_kind, _id, _signal, remote = false) {
      expect(released).toHaveLength(held); // never two slots at once
      asked.push(remote);
      if (!remote && needsMachine) return { granted: false, reason: 'no_match' };
      held += 1;
      return remote ? { granted: true, leaseId: 'remote', workerId, cancelled: lost.signal } : { granted: true, leaseId: 'local' };
    },
    renewLease: async () => 'granted',
    releaseLease: (id) => void released.push(id),
  };
  const blobs = new BlobStore(join(dir, 'blobs'));
  const step = workflow('feature').steps.find((s) => s.step_type === 'merge')!;
  const check = (remoteJobs: RemoteJobs, suffix = '', onOutput = (): void => undefined, checks?: Parameters<typeof writeProjectChecks>[1], timeoutMs?: number) => {
    const command = 'if [ -z "$RELAY_WORKER_HOME" ]; then echo local; exit 1; fi; test "$(cat .env config/linked)" = copiedcopied'
      + ` && test "$(cat change.txt)" = slice && test "$(cat "$RELAY_CHANGED_FILES")" = change.txt && ./config/run${suffix}`;
    conn.transaction(() => writeProjectChecks(conn, checks ?? [{ cwd: '.', command }]));
    return runCheck({ conn, blobs, worktrees, leases, remoteJobs, now: Date.now }, worktree.path, new AbortController().signal, onOutput,
      { worktree, step: timeoutMs ? { ...step, timeout_ms: timeoutMs } : step, sliceId: 's1', runId, dispatchId });
  };
  return { repo, dir, conn, blobs, leases, worktrees, runId, lost, asked, released, check, worktree, prepared, close: () => { conn.db.close(); cleanup(); } };
}

const jobsFor = (repoDir: string): RemoteJobs => {
  const jobs = createRemoteJobs({ repoDir, jobsDir, projectId: 'project-1', send: (message) => void server.send(message) });
  const receive = (message: ServerToEngine) => {
    if (message.type === 'worker.job') jobs.receive(message);
  };
  server.on('message', receive);
  onTestFinished(() => { server.off('message', receive); });
  return jobs;
};

/** What each job sent to a worker leaves out: its bundle's prerequisite commits, none when it carries the whole history. */
function watchBundles(jobs: RemoteJobs): string[][] {
  const sent: string[][] = [];
  const note = (jobId: string): void => {
    const [header = ''] = readFileSync(join(jobsDir, jobId, 'source.bundle'), 'latin1').split('\n\n');
    sent.push(header.split('\n').filter((line) => line.startsWith('-')).map((line) => line.slice(1, 41)));
  };
  const { run, open } = jobs;
  Object.assign(jobs, {
    run: (job: Parameters<RemoteJobs['run']>[0]) => (note(job.start.jobId), run(job)),
    open: (...args: Parameters<RemoteJobs['open']>) => {
      const link = open(...args);
      return { ...link, send: (frame: Parameters<typeof link.send>[0]) => {
        if (frame.type === 'job.start') note(args[1]);
        link.send(frame);
      } };
    },
  });
  return sent;
}

test('remote-incremental-bundle: a worker is sent only what is new in its run, and everything again once it has lost it', async () => {
  if (worker.killed) await startWorker();
  const { repo, check, worktree, asked, close } = await slice();
  try {
    const jobs = jobsFor(repo);
    const sent = watchBundles(jobs);
    const passes = () => expect(check(jobs, '', undefined, [{ cwd: '.', command: 'test -f change.txt' }])).resolves.toMatchObject({ passed: true });
    const head = () => sh(worktree.path, 'rev-parse', 'HEAD');
    const first = head();
    await passes();
    commit(worktree.path, { 'next.txt': 'x' });
    const second = head();
    await passes();
    await passes(); // the same commit again: it travels alone, on its parent
    expect(sent).toEqual([[], [first], [first]]);

    worker.kill('SIGKILL');
    await startWorker(); // its run folders are gone, which this computer does not know
    commit(worktree.path, { 'after.txt': 'x' });
    await passes();
    expect(sent.slice(3)).toEqual([[second], []]);
    expect(asked).toEqual([true, true, true, true]); // nothing fell back to this computer
  } finally {
    close();
  }
}, 30_000);

test('an AI turn sent to a worker that lost its copy is queued again, and then sent everything', async () => {
  if (worker.killed) await startWorker();
  const built = await slice();
  try {
    const sent: string[][][] = [];
    const run = turns(built, () => undefined, (jobs) => sent.push(watchBundles(jobs)));
    const start = sh(built.worktree.path, 'rev-parse', 'HEAD');
    expect(await run('review', '[rule]')).toMatchObject({ outcome: 'succeeded' });
    worker.kill('SIGKILL');
    await startWorker();
    expect(await run('review', '[rule]')).toEqual({ outcome: 'requeue', route: expect.anything(), ranOn: workerId });
    expect(new RuntimeStore(built.conn).workerLosses(built.runId)).toBe(0); // the worker is there: no loss to count
    expect(await run('review', '[rule]')).toMatchObject({ outcome: 'succeeded', ranOn: workerId });
    expect(built.asked).toEqual(['claude', 'claude', 'claude']); // nothing ran on this computer
    expect(sent[0]).toEqual([[], [sh(built.worktree.path, 'rev-parse', `${start}^`)], []]);
  } finally {
    built.close();
  }
}, 30_000);

// one worker serves all three in turn, so the second also proves a cancelled job left it free, and the last ends it
test.each(['remote-check-cancelled-lease', 'end-to-end-remote-check', 'remote-check-disconnect-fallback'])('%s', async (name) => {
  const { repo, conn, blobs, lost, asked, check, prepared, close } = await slice();
  try {
    const passes = name === 'end-to-end-remote-check';
    let cut = false;
    const result = await check(jobsFor(repo), passes ? '' : HANGS, () => {
      // the dispatch names its worker while the check is still running there
      if (!cut) expect(conn.prepare('SELECT worker_id AS id FROM step_dispatches').get()).toEqual({ id: workerId });
      if (passes || cut) return;
      cut = true;
      // a dead worker is noticed on its connection, before any lease is cancelled
      if (name === 'remote-check-cancelled-lease') lost.abort();
      else worker.kill('SIGKILL');
    });
    expect(result.passed).toBe(passes);
    expect(asked).toEqual(passes ? [true] : [true, false]);
    // the project's tools are prepared here only for the run here, never for checks the worker runs with its own
    expect(prepared).toHaveBeenCalledTimes(passes ? 0 : 1);
    const rows = conn.prepare('SELECT check_runs.outcome, check_runs.exit_code, check_runs.output_hash, check_runs.duration_ms, check_runs.lease_wait_ms, check_runs.cpu_budget, worker_id FROM check_runs JOIN step_dispatches ON dispatch_id = step_dispatches.id').all();
    expect(rows).toEqual([{
      outcome: passes ? 'passed' : 'failed', exit_code: passes ? 0 : 1, output_hash: expect.any(String),
      duration_ms: expect.any(Number), lease_wait_ms: expect.any(Number), cpu_budget: passes ? expect.any(Number) : null, worker_id: passes ? workerId : null,
    }]);
    expect(blobs.read(String(rows[0]?.['output_hash']))?.trim()).toBe(passes ? 'remote' : 'local');
    expect(conn.prepare('SELECT met FROM acceptance_checks').get()).toEqual({ met: passes ? 1 : 0 });
    expect(readdirSync(jobsDir)).toEqual([]);
  } finally {
    close();
  }
}, 20_000);

const MISSING = `echo "Error: Cannot find package 'left-pad' imported from /work/check.mjs"; exit 1`;
const FAILS = 'echo "AssertionError: expected 1 to be 2"; exit 1';

// only the worker has `RELAY_WORKER_HOME` set, so a command that looks for it fails there alone
test.each([
  ['remote-check-boot-fallback', [{ cwd: '.', command: `if [ -n "$RELAY_WORKER_HOME" ]; then ${MISSING}; fi` }], true, { passed: true }],
  ['remote-check-boot-fallback beside a real failure',
    [{ cwd: 'api', command: `if [ -n "$RELAY_WORKER_HOME" ]; then ${MISSING}; fi` }, { cwd: 'web', command: FAILS }], true, { passed: false, failureKind: 'tests_failed' }],
])('%s', async (_name, checks, fallsBack, outcome) => {
  if (worker.killed) await startWorker();
  const { repo, conn, asked, check, worktree, close } = await slice();
  try {
    commit(worktree.path, { 'api/a.txt': 'a', 'web/b.txt': 'b' });
    expect(await check(jobsFor(repo), '', undefined, checks)).toMatchObject(outcome);
    expect(asked).toEqual(fallsBack ? [true, false] : [true]);
    expect(conn.prepare('SELECT DISTINCT worker_id FROM check_runs JOIN step_dispatches ON dispatch_id = step_dispatches.id').all())
      .toEqual([{ worker_id: fallsBack ? null : workerId }]);
  } finally {
    close();
  }
}, 20_000);

// only the worker has `RELAY_WORKER_HOME` set: the worker's tests fail where this computer's pass, or both fail in their own words
const WORKER_ONLY = `if [ -n "$RELAY_WORKER_HOME" ]; then ${FAILS}; fi`;
const BOTH_FAIL = 'if [ -n "$RELAY_WORKER_HOME" ]; then echo "AssertionError: from the worker"; else echo "AssertionError: from here"; fi; exit 1';
test.each([
  ['second-opinion-pass', WORKER_ONLY, {}, [true, false], { passed: true }, ['failed', 'passed'], 1],
  ['second-opinion-fail-clean', BOTH_FAIL, {}, [true, false], { passed: false, failureKind: 'tests_failed' }, ['failed'], 0],
  ['second-opinion-local-refused', WORKER_ONLY, { needsMachine: true }, [true, false], { passed: false, failureKind: 'tests_failed' }, ['failed'], 0],
  // the step began long before the send (a lease wait, say): the worker's few seconds fit, but the step's limit is nearly spent
  ['second-opinion-no-time-left', WORKER_ONLY, { timeoutMs: 600_000, startedAgoMs: 582_000 }, [true], { passed: false, failureKind: 'tests_failed' }, ['failed'], 0],
])('%s', async (_name, command, { needsMachine, timeoutMs, startedAgoMs }: { needsMachine?: boolean; timeoutMs?: number; startedAgoMs?: number }, asks, outcome, outcomes, marked) => {
  if (worker.killed) await startWorker();
  const { repo, conn, blobs, asked, check, close } = await slice(needsMachine ? { needsMachine } : {});
  try {
    if (startedAgoMs) conn.prepare('UPDATE step_dispatches SET created_at = ?').run(Date.now() - startedAgoMs);
    expect(await check(jobsFor(repo), '', undefined, [{ cwd: '.', command }], timeoutMs)).toMatchObject(outcome);
    expect(asked).toEqual(asks);
    expect(conn.prepare(`SELECT json_extract(config_json, '$.commandEvidence.outcome') AS outcome,
      json_array_length(config_json, '$.commandEvidence.keys') AS failures FROM step_dispatches`).get())
      .toEqual(outcome.passed ? { outcome: 'passed', failures: 0 } : { outcome: 'tests_failed', failures: 1 });
    const rows = conn.prepare('SELECT outcome, output_hash AS hash FROM check_runs ORDER BY id').all() as { outcome: string; hash: string }[];
    expect(rows.map((row) => row.outcome)).toEqual(outcomes);
    expect(conn.prepare("SELECT count(*) AS n FROM step_dispatches WHERE json_extract(config_json, '$.overruled.workerId') = ?").get(workerId)).toEqual({ n: marked });
    // a failure that stands carries one computer's output only: this one's when it ruled, else the worker's
    if (_name === 'second-opinion-fail-clean') expect(blobs.read(rows[0]!.hash)).toContain('from here');
    // the dispatch names the computer whose result stands
    expect(conn.prepare('SELECT worker_id AS id FROM step_dispatches').get()).toEqual({ id: marked || _name === 'second-opinion-fail-clean' ? null : workerId });
  } finally {
    close();
  }
}, 20_000);

test('an overruled failure is recorded whole or not at all: a marker that cannot be written leaves no rows', async () => {
  if (worker.killed) await startWorker();
  const { repo, conn, check, close } = await slice();
  try {
    conn.db.exec(`CREATE TRIGGER refuse_marker BEFORE UPDATE ON step_dispatches WHEN json_extract(NEW.config_json, '$.overruled') IS NOT NULL
      BEGIN SELECT RAISE(ABORT, 'marker refused'); END`);
    await expect(check(jobsFor(repo), '', undefined, [{ cwd: '.', command: WORKER_ONLY }])).rejects.toThrow('marker refused');
    expect(conn.prepare('SELECT count(*) AS n FROM check_runs').get()).toEqual({ n: 0 });
  } finally {
    close();
  }
}, 20_000);

/** The slice's model steps as the live adapters run them, on the worker; one that runs here fails, saying so. */
function turns({ repo, dir, conn, blobs, leases, worktrees, runId }: Awaited<ReturnType<typeof slice>>, cut: () => void, watch: (jobs: RemoteJobs) => void = () => undefined) {
  const remoteJobs = jobsFor(repo);
  watch(remoteJobs);
  conn.db.exec(`UPDATE runs SET workflow_slug = 'feature', workflow_kind = 'delivery', pipeline_json = '{"usesWorktree":true,"steps":[]}';
    UPDATE slices SET spec_markdown = 'Build the thing.';`);
  writeFileSync(join(repo, '.git/info/exclude'), '.env\nconfig\n'); // the Setup's local files are never part of a build
  const catalog = [{ runner: 'claude', model: 'opus', available: true }];
  const tools = new ToolServer({ verdict: verdictTool(conn), task_done: cut });
  const grant = tools.grant.bind(tools);
  const inputs: ReturnType<typeof JobCaller.inputOf>[] = [];
  const granted = vi.spyOn(tools, 'grant').mockImplementation(caller => {
    inputs.push(JobCaller.inputOf(caller));
    return grant(caller);
  });
  const recordsDir = join(dir, 'records');
  const adapters = liveAdapters({
    conn, blobs, worktrees, leases, remoteJobs, recordsDir, now: Date.now,
    assemble: promptAssembler(conn, { recordsDir, readHost: async () => ({ rev: 1, rows: [{ do: 'Use helpers.', dont: 'Duplicate code.' }] }) }),
    deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => { throw new Error(HERE); },
  });
  let attempt = 0;
  /** How many signs of life the turns have given the main computer. */
  const beats = { count: 0 };
  return Object.assign(async (type: 'agent' | 'repair' | 'review', brief: string, lostWorker = new RuntimeStore(conn).lostWorker(runId, type)) => {
    const dispatchId = randomUUID() as DispatchId;
    conn.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 1, 1)").run(dispatchId, runId, type, type, ++attempt);
    const step = workflow('feature').steps.find((each) => each.step_type === type)!;
    const result = await adapters.steps[type].run({
      sliceId: 's1', runId, dispatchId, step: { ...step, brief, models: [{ runner: 'claude', model: 'opus' }] }, attempt: 1, triedRoutes: [], failedRoutes: [],
      mergeQueueSeq: null, lostWorker, decisions: [], signal: new AbortController().signal, heartbeat: () => void (beats.count += 1), routed: () => undefined,
    });
    // as the runner ends it
    if (result.outcome === 'requeue') new RuntimeStore(conn).endDispatches([dispatchId], 'interrupted', result.workerLost ? WORKER_LOST : result.summary ?? 'Run again', 1);
    return { ...result, ranOn: (conn.prepare('SELECT worker_id AS id FROM step_dispatches WHERE id = ?').get(dispatchId) as { id: string | null }).id };
  }, { beats, inputs, granted });
}

test('remote-turn-parity and remote-turn-interrupt-handling', async () => {
  if (worker.killed) await startWorker(); // the check tests ended the last one
  const built = await slice();
  try {
    const { worktree, repo, conn, dir } = built;
    const run = turns(built, () => void worker.kill('SIGKILL'));

    const start = sh(worktree.path, 'rev-parse', 'HEAD');
    new EngineeringStandardsStore(conn, 'project').save(0, [{ do: `Read ${repo}/shared.txt`, dont: 'Guess.' }]);
    new OwnersStore(conn).saveApproved(0, start, [{
      id: 'release', job: 'Release', paths: ['shared.txt'], protectedPatterns: ['publish('], pureRoots: [],
    }], new Map([['release', new Map([['publish(', 0]])]]));
    const build = await run('agent', `[capture] Check ${worktree.path}/change.txt:1`);
    const tip = sh(worktree.path, 'rev-parse', 'HEAD');
    expect(build).toMatchObject({ outcome: 'succeeded', ranOn: workerId, headCommit: tip });
    const output = sh(repo, 'show', `${tip}:built.txt`);
    const prompt: string = JSON.parse(output.slice('publish('.length, -1));
    expect(prompt).toContain('| Use helpers. | Duplicate code. |\n| Read shared.txt | Guess. |');
    expect(prompt).toContain('- `Release` — `shared.txt`');
    expect(prompt).toContain(GUIDE_INDEX);
    expect(prompt).not.toContain(readGuide('testing'));
    expect(prompt).not.toContain('publish(');
    expect(prompt).toContain('Check change.txt:1');
    expect(prompt).not.toContain(dir);
    expect(sh(worktree.path, 'log', '-1', '--format=%an')).toBe('Relay Test');
    expect(sh(worktree.path, 'log', '-1', '--format=%B')).toBe(sliceCommitMessage('Slice s1', 's1').trim());
    expect(sh(worktree.path, 'show', '--name-only', '--format=', 'HEAD')).toBe('built.txt');
    expect(sh(worktree.path, 'status', '--porcelain')).toBe('');
    expect(sh(repo, 'for-each-ref', 'refs/relay')).toBe('');
    expect(await checkGuardrails(conn, worktree.path, {
      from: start, to: tip, materialized: true, signal: new AbortController().signal,
    })).toMatchObject({
      passed: false, basis: { from: start, to: tip },
      findings: [{ rule: 'outside', path: 'built.txt', pattern: 'publish(' }],
    });

    expect(await run('repair', 'Change nothing')).toMatchObject({ outcome: 'failed', failureKind: 'empty_build', ranOn: workerId });
    expect(await run('review', '[rule]')).toMatchObject({ outcome: 'succeeded', verdict: 'approve', summary: 'Reads well on the worker', ranOn: workerId });

    expect(await run('repair', '[stray]')).toMatchObject({ outcome: 'failed', failureKind: 'scope_violation', ranOn: workerId });
    expect(sh(worktree.path, 'rev-parse', 'HEAD')).toBe(build.headCommit);
    expect(sh(worktree.path, 'status', '--porcelain')).toBe('');

    // the attempt after a lost worker runs here
    expect(await run('repair', '[cut]')).toMatchObject({ outcome: 'requeue', workerLost: true });
    expect(run.inputs).toEqual([start, ...Array<string>(4).fill(build.headCommit!)].map(inputCommit => ({ inputCommit, localPath: null })));
    for (const [caller] of run.granted.mock.calls) expect(JobCaller.inputOf(caller)).toBeUndefined();
    expect(await run('repair', '[cut]')).toMatchObject({ outcome: 'failed', summary: expect.stringContaining(HERE), ranOn: null });
    // each turn that may travel names its own AI tool
    expect(built.asked).toEqual([...Array<string>(5).fill('claude'), false]);
    expect(sh(worktree.path, 'rev-parse', 'HEAD')).toBe(build.headCommit);
    expect(readdirSync(jobsDir)).toEqual([]);
  } finally {
    built.close();
  }
}, 20_000);

test('a build that cannot be sent runs here', async () => {
  const built = await slice();
  const { repo, conn, asked, check, worktree, close } = built;
  try {
    symlinkSync(tmpdir(), join(repo, 'config/outside'));
    conn.transaction(() => writeSetup(conn, { localFiles: ['.env', 'config/run', 'config/linked', 'config/outside'] }));
    expect(await check(jobsFor(repo))).toMatchObject({ passed: false, summary: expect.stringContaining('config/outside') });
    expect(asked).toEqual([true, false]);

    conn.transaction(() => writeSetup(conn, { localFiles: ['.env', 'config/run', 'config/linked'] }));
    writeFileSync(join(worktree.path, 'left-over.txt'), '');
    expect(await check(jobsFor(repo))).toMatchObject({ passed: false, summary: expect.stringContaining('local') });
    expect(asked).toEqual([true, false, false]); // the dirty build is not even offered to a worker
    expect(await turns(built, () => undefined)('repair', 'Fix it')).toMatchObject({ outcome: 'failed', summary: expect.stringContaining(HERE), ranOn: null });
  } finally {
    close();
  }
});

test('a project needing a machine this computer is not never falls back here: the worker\'s result stands, a lost worker is replaced, an unsendable build holds', async () => {
  if (worker.killed) await startWorker();
  const built = await slice({ needsMachine: true });
  const { repo, conn, asked, check, worktree, prepared, close } = built;
  try {
    // a check that could not run on the worker keeps that result rather than run where the project cannot
    expect(await check(jobsFor(repo), '', undefined, [{ cwd: '.', command: `if [ -n "$RELAY_WORKER_HOME" ]; then ${MISSING}; fi` }])).toMatchObject({ passed: false });
    expect(asked).toEqual([true, false]);
    expect(prepared).not.toHaveBeenCalled();
    expect(conn.prepare('SELECT DISTINCT worker_id FROM check_runs JOIN step_dispatches ON dispatch_id = step_dispatches.id').all()).toEqual([{ worker_id: workerId }]);

    // the attempt after a lost worker asks for another fitting machine, never this one
    const run = turns(built, () => undefined);
    expect(await run('review', '[rule]', true)).toMatchObject({ outcome: 'succeeded', ranOn: workerId });
    expect(asked.slice(2)).toEqual(['claude']);

    // a build that cannot be sent holds, saying why, with nothing run here
    writeFileSync(join(worktree.path, 'left-over.txt'), '');
    await expect(check(jobsFor(repo))).rejects.toThrow(/^No computer that can run this project is available\..*uncommitted files/);
    expect(await run('repair', 'Fix it')).toMatchObject({
      outcome: 'failed', hold: { code: 'owner_requested', reason: expect.stringContaining('uncommitted files') }, ranOn: null,
    });
    // the turn is granted a worker, cannot be sent there, and is then refused here
    expect(asked.slice(3)).toEqual([false, 'claude', false]);
    expect(prepared).not.toHaveBeenCalled();
  } finally {
    close();
  }
}, 20_000);

/** A setup script that installs `mytool` (printing `version`) and notes each run in `log`; `wait` runs first. */
const toolsScript = (version: string, log: string, wait = '') =>
  `${wait}mkdir -p "$TOOLS_DIR/bin"\nprintf '#!/bin/sh\\necho ${version}\\n' > "$TOOLS_DIR/bin/mytool"\nchmod +x "$TOOLS_DIR/bin/mytool"\necho ${version} >> '${log}'\n`;
const builds = (log: string): string[] => (existsSync(log) ? readFileSync(log, 'utf8').trim().split('\n') : []);
const usesTool = (version: string) => [{ cwd: '.', command: `test "$(mytool)" = ${version}` }];

test('a project\'s tools follow it across machines: placed on a fitting worker, rebuilt only when a commit changes them, caught up after an offline spell, absent for legacy projects', async () => {
  if (worker.killed) await startWorker();
  const log = join(root, `setups-${randomUUID()}`);
  const built = await slice({ needsMachine: true, tools: toolsScript('tool-v1', log) });
  const { repo, conn, asked, check, worktree, prepared, close } = built;
  try {
    // this computer cannot match, so the worker prepares the tools and runs the check with them
    expect(await check(jobsFor(repo), '', undefined, usesTool('tool-v1'))).toMatchObject({ passed: true });
    expect(asked).toEqual([true]);
    expect(prepared).not.toHaveBeenCalled();
    expect(conn.prepare('SELECT DISTINCT worker_id FROM check_runs JOIN step_dispatches ON dispatch_id = step_dispatches.id').all()).toEqual([{ worker_id: workerId }]);
    expect(builds(log)).toEqual(['tool-v1']);

    // a commit that does not touch the setup reuses the tools; one that changes the setup script rebuilds them
    commit(worktree.path, { 'unrelated.txt': 'x' });
    expect(await check(jobsFor(repo), '', undefined, usesTool('tool-v1'))).toMatchObject({ passed: true });
    expect(builds(log)).toEqual(['tool-v1']);
    commit(worktree.path, { 'tools.sh': toolsScript('tool-v2', log) });
    expect(await check(jobsFor(repo), '', undefined, usesTool('tool-v2'))).toMatchObject({ passed: true });
    expect(builds(log)).toEqual(['tool-v1', 'tool-v2']);

    // a worker offline while the tools changed builds the new ones on its first job back
    worker.kill('SIGKILL');
    commit(worktree.path, { 'tools.sh': toolsScript('tool-v3', log) });
    await startWorker();
    expect(await check(jobsFor(repo), '', undefined, usesTool('tool-v3'))).toMatchObject({ passed: true });
    expect(builds(log)).toEqual(['tool-v1', 'tool-v2', 'tool-v3']);
    expect(asked).toEqual([true, true, true, true]);
  } finally {
    close();
  }

  // a project that declares nothing runs on the worker as before: nothing set up, no tools folder or tools on its path
  const environments = readdirSync(join(root, 'home', 'environments'));
  const legacy = await slice();
  try {
    const bare = [{ cwd: '.', command: 'test -f .env && test -z "$TOOLS_DIR" && ! command -v mytool' }];
    expect(await legacy.check(jobsFor(legacy.repo), '', undefined, bare)).toMatchObject({ passed: true });
    expect(legacy.asked).toEqual([true]);
    expect(readdirSync(join(root, 'home', 'environments'))).toEqual(environments);
  } finally {
    legacy.close();
  }
}, 40_000);

test('a first-time tool setup that is still running does not fail the AI turn waiting for it', async () => {
  if (worker.killed) await startWorker();
  const log = join(root, `setups-${randomUUID()}`);
  const [started, gate] = [join(root, `started-${randomUUID()}`), join(root, `gate-${randomUUID()}`)];
  // the setup holds until the test opens the gate, however long that takes: no clock decides when it ends
  const built = await slice({ tools: toolsScript('tool-cold', log, `touch '${started}'\nwhile [ ! -e '${gate}' ]; do sleep 0.05; done\n`) });
  try {
    const run = turns(built, () => undefined);
    const turn = run('agent', '[write]');
    let settled = false;
    void turn.finally(() => { settled = true; });
    await vi.waitFor(() => expect(existsSync(started)).toBe(true), { timeout: 15_000 });
    // the held setup keeps telling the main computer it is alive, so the idle watchdog never ends the turn
    const beatsBefore = run.beats.count;
    await vi.waitFor(() => expect(run.beats.count).toBeGreaterThan(beatsBefore), { timeout: 15_000, interval: 100 });
    expect(settled).toBe(false);
    expect(existsSync(log)).toBe(false);
    writeFileSync(gate, '');
    expect(await turn).toMatchObject({ outcome: 'succeeded', ranOn: workerId });
    expect(builds(log)).toEqual(['tool-cold']);
  } finally {
    built.close();
  }
}, 30_000);
