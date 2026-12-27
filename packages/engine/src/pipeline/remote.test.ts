import type { DispatchId, ServerToEngine } from '@relay-v3/contract';
import { BlobStore, writeProjectChecks } from '@relay-v3/storage';
import { build } from 'esbuild';
import { fork, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { chmodSync, mkdirSync, mkdtempSync, readdirSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, beforeAll, expect, test } from 'vitest';
import { commit, sh, tempRepo, testWorktrees } from '../git/fixture';
import { sliceCommitMessage } from '../git/merge-queue';
import { subscription } from '../routing/fixture';
import { ToolServer } from '../tools/server';
import { verdictTool } from '../tools/verdict';
import { RecipeStore } from '../recipes/store';
import type { LeaseClient } from '../views/session';
import { savePairing } from '../worker/credential';
import { liveAdapters, runCheck } from './adapters';
import { addSlice, testProject, workflow } from './fixture';
import { RuntimeStore } from './runtime';
import { createRemoteJobs, type RemoteJobs } from './remote-jobs';

/** The real server side of remote jobs in a process of its own: the engine reaches it only over IPC, as in production. */
const SERVER = `
  import { openGlobalStore } from '@relay-v3/storage';
  import { createServer } from 'node:http';
  import { join } from 'node:path';
  import { router } from './http/router';
  import { createWorkerFiles } from './http/worker-files';
  import { createJobRelay } from './worker/jobs';
  import { createWorkerLink } from './worker/link';
  const [workerId, credential, jobsDir] = process.argv.slice(2);
  const { conn, store } = openGlobalStore(':memory:');
  store.workers.create({ id: workerId, name: 'box', credential });
  conn.onChange(({ table }) => {
    if (table === 'workers' && store.workers.list()[0].status === 'online') process.send({ online: true });
  });
  const link = createWorkerLink({ workers: store.workers });
  const files = createWorkerFiles({ workers: store.workers });
  const relay = createJobRelay({
    link, files, dirOf: (_projectId, jobId) => join(jobsDir, jobId),
    placement: (_projectId, leaseId) => (leaseId === 'remote' ? workerId : undefined),
    send: (_projectId, message) => process.send(message),
  });
  process.on('message', (message) => relay.receive('p', message));
  process.on('disconnect', () => process.exit());
  const server = createServer(router(files.routes, (_req, res) => void res.writeHead(404).end()));
  server.on('upgrade', (req, socket, head) => link.accept(req, socket, head));
  server.listen(0, '127.0.0.1', () => process.send({ port: server.address().port }));
`;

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

/**
 * Stands in for the worker's `claude-agent-acp`: its prompt says what it does. It reaches Relay as relay-mcp would, with the
 * address and token the worker gave its session.
 */
const AGENT = `#!/usr/bin/env node
const { writeFileSync } = require('node:fs');
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let env;
require('node:readline').createInterface({ input: process.stdin }).on('line', async (line) => {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') {
    env = Object.fromEntries(params.mcpServers[0].env.map(({ name, value }) => [name, value]));
    return send({ id, result: { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] } });
  }
  if (method !== 'session/prompt') return void (id !== undefined && send({ id, result: {} }));
  const [{ text }] = params.prompt;
  const call = (name, args) => fetch(env.RELAY_TOOL_URL + '/call', { method: 'POST', headers: { authorization: 'Bearer ' + env.RELAY_TOOL_TOKEN }, body: JSON.stringify({ name, arguments: args }) });
  if (text.includes('[write]')) writeFileSync('built.txt', 'built on the worker');
  if (text.includes('[stray]')) writeFileSync('stray.ts', 'out of scope');
  if (text.includes('[rule]')) await call('verdict', { verdict: 'approve', summary: 'Reads well on the worker' });
  if (text.includes('[cut]')) return void call('task_done', { task: 1 });
  send({ id, result: { stopReason: 'end_turn' } });
});
`;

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
  writeFileSync(join(bin, 'claude-agent-acp'), AGENT, { mode: 0o755 });
  // the worker user's own git settings, which would drop the build's file or fail its commit
  writeFileSync(join(root, 'ignored'), 'built.txt\n');
  writeFileSync(join(root, 'gitconfig'), `[core]\n\texcludesFile = ${join(root, 'ignored')}\n[commit]\n\tgpgsign = true\n[gpg]\n\tprogram = false\n`);
  const env = { ...process.env, GIT_CONFIG_GLOBAL: join(root, 'gitconfig'), RELAY_WORKER_HOME: home, PATH: `${bin}${delimiter}${process.env['PATH'] ?? ''}` };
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
  rmSync(root, { recursive: true, force: true });
});

/** A slice with a committed build, whose check passes only on a worker given exactly the recipe's files. */
async function slice() {
  const { repo, root: dir, cleanup } = tempRepo();
  const conn = testProject();
  const [runId, dispatchId] = [randomUUID(), randomUUID()];
  addSlice(conn, 's1', 'active');
  conn.prepare("INSERT INTO runs (id, slice_id, objective, pipeline_json, state, created_at, updated_at) VALUES (?, 's1', 'Check', '[]', 'active', 1, 1)").run(runId);
  conn.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, state, created_at, updated_at) VALUES (?, ?, 'test', 'command', 'running', 1, 1)").run(dispatchId, runId);
  conn.db.exec("INSERT INTO acceptance_checks (slice_id, position, check_key, text, proof, met) VALUES ('s1', 1, 'tests', 'Pass', 'tests', 0)");
  const worktrees = testWorktrees(conn, dir, repo);
  const worktree = await worktrees.createBuild(runId, 'slice');
  commit(worktree.path, { 'change.txt': 'slice' });
  writeFileSync(join(repo, '.env'), 'copied');
  mkdirSync(join(repo, 'config/empty'), { recursive: true });
  writeFileSync(join(repo, 'config/run'), '#!/bin/sh\necho remote\n');
  chmodSync(join(repo, 'config/run'), 0o755);
  symlinkSync('../.env', join(repo, 'config/linked'));
  new RecipeStore(conn).save('build', { copy: ['.env'], link: ['config'] }, 1);

  const asked: boolean[] = [];
  const released: string[] = [];
  const lost = new AbortController();
  const leases: LeaseClient = {
    async requestLease(_kind, _id, _signal, remote = false) {
      expect(released).toHaveLength(asked.length); // never two slots at once
      asked.push(remote);
      return remote ? { granted: true, leaseId: 'remote', workerId, cancelled: lost.signal } : { granted: true, leaseId: 'local' };
    },
    renewLease: async () => 'granted',
    releaseLease: (id) => void released.push(id),
  };
  const blobs = new BlobStore(join(dir, 'blobs'));
  const step = workflow('feature').steps.find((s) => s.step_type === 'command')!;
  const check = (remoteJobs: RemoteJobs, suffix = '', onOutput = (): void => undefined) => {
    const command = 'if [ ! -f .env ]; then echo local; exit 1; fi; test "$(cat .env config/linked)" = copiedcopied && test -d config/empty'
      + ` && test "$(cat change.txt)" = slice && test "$(cat "$RELAY_CHANGED_FILES")" = change.txt && ./config/run${suffix}`;
    conn.transaction(() => writeProjectChecks(conn, [{ cwd: '.', command }]));
    return runCheck({ conn, blobs, worktrees, leases, remoteJobs, now: Date.now }, worktree.path, new AbortController().signal, onOutput,
      { worktree, step, sliceId: 's1', runId, dispatchId });
  };
  return { repo, dir, conn, blobs, leases, worktrees, runId, lost, asked, released, check, worktree, close: () => { conn.db.close(); cleanup(); } };
}

const jobsFor = (repoDir: string, workersOnly = false): RemoteJobs => {
  const jobs = createRemoteJobs({ repoDir, jobsDir, send: (message) => void server.send(message), workersOnly: async () => workersOnly });
  server.on('message', (message: ServerToEngine) => {
    if (message.type === 'worker.job') jobs.receive(message);
  });
  return jobs;
};

// one worker serves all three in turn, so the second also proves a cancelled job left it free, and the last ends it
test.each(['remote-check-cancelled-lease', 'end-to-end-remote-check', 'remote-check-disconnect-fallback'])('%s', async (name) => {
  const { repo, conn, blobs, lost, asked, check, close } = await slice();
  try {
    const passes = name === 'end-to-end-remote-check';
    let cut = false;
    const result = await check(jobsFor(repo), passes ? '' : HANGS, () => {
      if (passes || cut) return;
      cut = true;
      // a dead worker is noticed on its connection, before any lease is cancelled
      if (name === 'remote-check-cancelled-lease') lost.abort();
      else worker.kill('SIGKILL');
    });
    expect(result.passed).toBe(passes);
    expect(asked).toEqual(passes ? [true] : [true, false]);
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

/** The slice's model steps as the live adapters run them, on the worker; one that runs here fails, saying so. */
function turns({ repo, dir, conn, blobs, leases, worktrees, runId }: Awaited<ReturnType<typeof slice>>, cut: () => void, workersOnly = false) {
  conn.db.exec(`UPDATE runs SET workflow_slug = 'feature', workflow_kind = 'delivery', pipeline_json = '{"usesWorktree":true,"steps":[]}';
    UPDATE slices SET spec_markdown = 'Build the thing.';`);
  writeFileSync(join(repo, '.git/info/exclude'), '.env\nconfig\n'); // the recipe's files are never part of a build
  const catalog = [{ runner: 'claude', model: 'opus', available: true }];
  const tools = new ToolServer({ verdict: verdictTool(conn), task_done: cut });
  const adapters = liveAdapters({
    conn, blobs, worktrees, leases, remoteJobs: jobsFor(repo, workersOnly), recordsDir: join(dir, 'records'), now: Date.now,
    deployment: () => Promise.resolve({ integrationKey: 'relay', mode: 'none' }),
    tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['relay-mcp'] },
    snapshots: () => ({ workflows: { type: 'snapshot.workflows', workflows: [workflow('feature')], catalog }, quota: { subscriptions: [subscription('claude', 0)] }, agents: null, config: null }),
    spawn: () => { throw new Error(HERE); },
  });
  let attempt = 0;
  return async (type: 'agent' | 'repair' | 'review', brief: string, lostWorker = false) => {
    const dispatchId = randomUUID() as DispatchId;
    conn.prepare("INSERT INTO step_dispatches (id, run_id, step_name, step_type, attempt, state, created_at, updated_at) VALUES (?, ?, ?, ?, ?, 'running', 1, 1)").run(dispatchId, runId, type, type, ++attempt);
    const step = workflow('feature').steps.find((each) => each.step_type === type)!;
    const result = await adapters.steps[type].run({
      sliceId: 's1', runId, dispatchId, step: { ...step, brief, models: [{ runner: 'claude', model: 'opus' }] }, attempt: 1, triedRoutes: [], failedRoutes: [],
      mergeQueueSeq: null, lostWorker, decisions: [], signal: new AbortController().signal, heartbeat: () => undefined, routed: () => undefined,
    });
    // as the runner ends it
    if (result.outcome === 'requeue') new RuntimeStore(conn).endDispatches([dispatchId], 'interrupted', result.summary ?? '', 1);
    return { ...result, ranOn: (conn.prepare('SELECT worker_id AS id FROM step_dispatches WHERE id = ?').get(dispatchId) as { id: string | null }).id };
  };
}

test('remote-turn-parity and remote-turn-interrupt-handling', async () => {
  if (worker.killed) await startWorker(); // the check tests ended the last one
  const built = await slice();
  try {
    const { worktree, repo } = built;
    const run = turns(built, () => void worker.kill('SIGKILL'));

    const build = await run('agent', '[write]');
    expect(build).toMatchObject({ outcome: 'succeeded', ranOn: workerId, headCommit: sh(worktree.path, 'rev-parse', 'HEAD') });
    expect(sh(worktree.path, 'log', '-1', '--format=%an')).toBe('Relay Test');
    expect(sh(worktree.path, 'log', '-1', '--format=%B')).toBe(sliceCommitMessage('Slice s1', 's1').trim());
    expect(sh(worktree.path, 'show', '--name-only', '--format=', 'HEAD')).toBe('built.txt');
    expect(sh(worktree.path, 'status', '--porcelain')).toBe('');
    expect(sh(repo, 'for-each-ref', 'refs/relay')).toBe('');

    expect(await run('repair', 'Change nothing')).toMatchObject({ outcome: 'failed', failureKind: 'empty_build', ranOn: workerId });
    expect(await run('review', '[rule]')).toMatchObject({ outcome: 'succeeded', verdict: 'approve', summary: 'Reads well on the worker', ranOn: workerId });

    expect(await run('repair', '[stray]')).toMatchObject({ outcome: 'failed', failureKind: 'scope_violation', ranOn: workerId });
    expect(sh(worktree.path, 'rev-parse', 'HEAD')).toBe(build.headCommit);
    expect(sh(worktree.path, 'status', '--porcelain')).toBe('');

    // the attempt after a lost worker runs here; where only workers may run it, it is sent again
    expect(await run('repair', '[cut]')).toMatchObject({ outcome: 'requeue', workerLost: true });
    expect(await run('repair', '[cut]', true)).toMatchObject({ outcome: 'failed', summary: expect.stringContaining(HERE), ranOn: null });
    expect(await turns(built, () => void worker.kill('SIGKILL'), true)('repair', '[cut]', true)).toMatchObject({ outcome: 'requeue', workerLost: true });
    expect(sh(worktree.path, 'rev-parse', 'HEAD')).toBe(build.headCommit);
    expect(readdirSync(jobsDir)).toEqual([]);
  } finally {
    built.close();
  }
}, 20_000);

test('a build that cannot be sent runs here, and a workers-only project never does', async () => {
  const built = await slice();
  const { repo, asked, released, lost, check, worktree, close } = built;
  try {
    symlinkSync(tmpdir(), join(repo, 'config/outside'));
    expect(await check(jobsFor(repo))).toMatchObject({ passed: false, summary: expect.stringContaining('local') });
    expect(asked).toEqual([true, false]);
    await expect(check(jobsFor(repo, true))).rejects.toThrow('could not be sent to a worker');
    expect(asked).toEqual([true, false, true]);

    rmSync(join(repo, 'config/outside'));
    writeFileSync(join(worktree.path, 'left-over.txt'), '');
    await expect(check(jobsFor(repo, true))).rejects.toThrow('uncommitted files');
    expect(asked).toHaveLength(3);
    expect(await turns(built, () => undefined)('repair', 'Fix it')).toMatchObject({ outcome: 'failed', summary: expect.stringContaining(HERE), ranOn: null });
    expect(await turns(built, () => undefined, true)('review', 'Read it')).toMatchObject({ failureKind: 'did_not_run', summary: expect.stringContaining('uncommitted files') });

    // as in a real disconnect, the job's lease is cancelled under it: still a lost worker, for the runner to run again or hold
    rmSync(join(worktree.path, 'left-over.txt'), { force: true });
    asked.length = released.length = 0;
    const cut = createRemoteJobs({ repoDir: repo, jobsDir, send: () => queueMicrotask(() => lost.abort()), workersOnly: async () => true });
    await expect(check(cut)).rejects.toMatchObject({ name: 'RemoteJobError', lost: true });
    expect(asked).toEqual([true]);
  } finally {
    close();
  }
});
