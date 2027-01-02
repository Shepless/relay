// The worker daemon and its jobs: transfer, cancellation, cleanup and the guards on what runs on a helper machine.
import { type JobId, parseServerFrame, parseWorkerFrame, RELAY_SUDOERS, type RunId, type ServerFrame, type ServerToEngine, WORKER_LIMITS, type WorkerCapabilities, workerCaptureFile, type WorkerFrame } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { type ChildProcess, execFile, execFileSync, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, utimesSync, writeFileSync } from 'node:fs';
import { copyFile, mkdir, writeFile } from 'node:fs/promises';
import { availableParallelism, homedir, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { remoteSpawn, type WorkerJobLink } from '../../src/acp/remote-process';
import { AcpSession } from '../../src/acp/session';
import { dialectFor } from '../../src/dialects/registry';
import { spawnRunner } from '../../src/execution/agent-launch';
import { checkpointWorkspace } from '../../src/execution/setup-runner';
import { createBundle, JOB_REF } from '../../src/git/bundle';
import { remoteCapture } from '../../src/pipeline/remote-capture';
import { createRemoteJobs } from '../../src/pipeline/remote-jobs';
import { httpToolClient } from '../../src/tools/bridge';
import { ToolServer } from '../../src/tools/server';
import type { BrowserDriver } from '../../src/visual-qa/types';
import { dropAdmin, type Sudo } from '../../src/worker/admin';
import { type AgentOutcome, createWorkerAgents } from '../../src/worker/agent';
import { commitLeft } from '../../src/worker/agent-jobs';
import { createSignInHost } from '../../src/worker/auth';
import { captureOnWorker } from '../../src/worker/capture';
import { runWorkerChecks } from '../../src/worker/checks';
import { claimHome, type PairedWorker, readPairing, savePairing, workerHome } from '../../src/worker/credential';
import { createWorkerJobs } from '../../src/worker/jobs';
import { availableMemoryOf, createTelemetrySampler, redeemPairingCode, runLink, type WorkerSession } from '../../src/worker/link';
import { createLogRing } from '../../src/worker/log-ring';
import { runWorker, type WorkerDeps } from '../../src/worker/main';
import { RESTART_EXIT_CODE, selfUpdate, type SelfUpdateOptions } from '../../src/worker/self-update';
import { createSupervision, darwinSystem, hostSystem, linuxSystem } from '../../src/worker/supervision';
import { openToolForward } from '../../src/worker/tool-forward';
import { prepareRunWorkspace, type WorkspaceInput } from '../../src/worker/workspace';
import { DISPATCH, dispatchProject } from '../_helpers/acp';
import { commit, read, sh, tempRepo } from '../_helpers/git';

describe('agent', () => {
// Real path: macOS reaches its temp folder through a symlink, and a started tool reports where that leads.
const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-worker-agent-')));
afterAll(() => rmSync(root, { recursive: true, force: true }));

// An ACP tool that, on a prompt, calls Relay as relay-mcp would and says what it was given; "sign out" refuses it, "crash" kills it.
const AGENT = join(root, 'agent.mjs');
writeFileSync(AGENT, `
import { createInterface } from 'node:readline';
const send = (message) => process.stdout.write(JSON.stringify({ jsonrpc: '2.0', ...message }) + '\\n');
let opened;
for await (const line of createInterface({ input: process.stdin })) {
  const { id, method, params } = JSON.parse(line);
  if (method === 'session/new') {
    opened = params;
    send({ id, result: { sessionId: 'thread-1', configOptions: [{ id: 'model', category: 'model' }] } });
  } else if (method === 'session/prompt' && params.prompt[0].text === 'sign out') {
    send({ id, error: { code: -32000, message: 'Authentication required' } });
  } else if (method === 'session/prompt' && params.prompt[0].text === 'crash') {
    process.kill(process.pid, 'SIGKILL');
  } else if (method === 'session/prompt') {
    const relay = opened.mcpServers[0];
    const env = Object.fromEntries(relay.env.map(({ name, value }) => [name, value]));
    const answer = await fetch(env.RELAY_TOOL_URL + '/list', { method: 'POST', headers: { authorization: 'Bearer ' + env.RELAY_TOOL_TOKEN }, body: '{}' });
    const text = JSON.stringify({ cwd: opened.cwd, command: relay.command, status: answer.status, listed: Object.keys(await answer.json()), here: process.cwd(), cores: process.env.RELAY_CPU_BUDGET });
    send({ method: 'session/update', params: { sessionId: 'thread-1', update: { sessionUpdate: 'agent_message_chunk', content: { type: 'text', text } } } });
    send({ id, result: { stopReason: 'end_turn' } });
  } else if (id !== undefined) send({ id, result: {} });
}
`);

const capabilities: WorkerCapabilities = {
  os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1024, browser: { ready: false }, webgl: { ready: false },
  tools: [{ name: 'claude', ready: true, signedIn: true }, { name: 'codex', ready: true, signedIn: true }],
};

/** Each supervised group: where it works and whether it was let go. */
const supervised: { dir: string; over: boolean }[] = [];
const agents = createWorkerAgents({
  mcpCommand: ['worker-mcp'],
  lapsed: async () => agents.capabilities(capabilities),
  supervise: (pid, dir) => {
    const group = { dir, over: pid === undefined };
    supervised.push(group);
    return () => { group.over = true; };
  },
  spawn: (_command, _args, cwd, env, budget) => spawnRunner(process.execPath, [AGENT], cwd, env, budget),
});

/** A session on the main computer joined to a worker turn, every frame read back as the wire would. */
async function remoteTurn(jobId: JobId) {
  let toMain: (frame: WorkerFrame) => void = () => undefined;
  const stopping = new AbortController();
  let outcome: Promise<AgentOutcome> | undefined;
  const sent: WorkerFrame[] = [];
  const fromWorker = (frame: WorkerFrame): void => {
    const read = parseWorkerFrame(JSON.stringify(frame));
    if (!read.ok) throw new Error(read.reason);
    sent.push(read.frame);
    toMain(read.frame);
  };
  const turn = agents.turn({ jobId, runner: 'claude', send: fromWorker });
  const link: WorkerJobLink = {
    send: (frame) => {
      const read = parseServerFrame(JSON.stringify(frame));
      if (!read.ok) throw new Error(read.reason);
      if (frame.type === 'job.start') {
        outcome = turn.run(root, stopping.signal);
        void outcome.then((done) => fromWorker({ type: 'job.done', jobId, inputCommit: 'a'.repeat(40), resultCommit: null, ...done }));
      } else if (frame.type === 'job.cancel') stopping.abort();
      else if (frame.type === 'job.input' || frame.type === 'job.tool.result') turn.receive(frame);
    },
    listen: (heard) => {
      toMain = heard;
      return () => { toMain = () => undefined; };
    },
    lost: new AbortController().signal,
  };
  const conn = dispatchProject();
  const tools = new ToolServer({});
  const session = await AcpSession.start({
    conn, blobs: new BlobStore(mkdtempSync(join(root, 'blobs-'))), dialect: dialectFor('claude'),
    spawn: remoteSpawn(link, { jobId, runId: '33333333-3333-4333-8333-333333333333' as RunId, inputCommit: 'a'.repeat(40), runner: 'claude' }, tools),
    route: { runner: 'claude', model: 'opus' }, agentName: 'Coder', caller: { role: 'worker', sessionId: 'w1', dispatchId: DISPATCH },
    cwd: '/main/wt', command: ['claude-acp'], tools: { server: tools, url: 'http://127.0.0.1:1', mcpCommand: ['main-mcp'] },
  });
  /** The text of each of the agent's messages in the transcript. */
  const said = (): string[] => (conn.prepare("SELECT payload_json FROM items WHERE session_id = ? AND kind = 'agent_message_chunk' ORDER BY ordinal").all('w1') as { payload_json: string }[])
    .map((row) => (JSON.parse(row.payload_json) as { text: string }).text);
  return { session, said, sent, outcome: () => outcome!, stop: () => stopping.abort() };
}

test('runs the tool in the worker folder with its Relay calls answered by main, and marks only the tool whose sign-in failed as signed out', async () => {
  const first = await remoteTurn('44444444-4444-4444-8444-444444444441' as JobId);
  expect(await first.session.prompt('Build it', 'step')).toMatchObject({ state: 'done' });
  const [said] = first.said();
  expect(JSON.parse(said!)).toEqual({ cwd: root, command: 'worker-mcp', status: 200, listed: ['tools'], here: root, cores: String(availableParallelism()) });
  expect(supervised).toEqual([{ dir: root, over: false }]);
  first.stop();
  expect(await first.outcome()).toMatchObject({ status: 'cancelled' });
  expect(supervised).toEqual([{ dir: root, over: true }]);

  expect(agents.capabilities(capabilities)).toEqual(capabilities);
  const beside = await remoteTurn('44444444-4444-4444-8444-444444444444' as JobId);
  const second = await remoteTurn('44444444-4444-4444-8444-444444444442' as JobId);
  expect(await second.session.prompt('sign out', 'step')).toMatchObject({ state: 'failed' });
  second.stop();
  await second.outcome();
  // the server hears of the lapse before the job ends, so the freed slot is not offered another claude turn
  const told = second.sent.filter(({ type }) => type === 'reprobed' || type === 'job.done');
  expect(told).toMatchObject([
    { type: 'reprobed', capabilities: { tools: [{ name: 'claude', ready: true, signedIn: false }, { name: 'codex', ready: true, signedIn: true }] } },
    { type: 'job.done' },
  ]);
  const refused = agents.turn({ jobId: '44444444-4444-4444-8444-444444444443' as JobId, runner: 'claude', send: vi.fn() });
  expect(await refused.run(root, new AbortController().signal)).toMatchObject({ status: 'failed', error: expect.stringContaining('not signed in') });

  // a turn already running keeps its own ending, and a tool ended by a signal has not succeeded
  expect(await beside.session.prompt('crash', 'step')).toMatchObject({ state: 'failed' });
  expect(await beside.outcome()).toEqual({ status: 'failed', exitCode: null, error: 'claude was killed by SIGKILL' });
  agents.signedIn('claude');
  expect(agents.capabilities(capabilities)).toEqual(capabilities);
});

test('commands the tool runs see the project\'s tools, its pinned node included, while the tool itself starts on the machine\'s own node', async () => {
  const tools = join(root, 'project-tools');
  const machine = join(root, 'machine-tools');
  mkdirSync(tools);
  mkdirSync(machine);
  // A project pinning an old Node: starting anything with it fails, as an old runtime would on a modern CLI.
  for (const [name, body] of [['node', 'echo "old node" >&2; exit 9'], ['projectcc', 'echo project-compiler']] as const) {
    writeFileSync(join(tools, name), `#!/bin/sh\n${body}\n`);
    chmodSync(join(tools, name), 0o755);
  }
  // An installed AI tool as npm lays one out: a script that asks `env` for node, found by name on the machine's PATH.
  writeFileSync(join(machine, 'fake-acp'), `#!/usr/bin/env node
import { execFileSync, spawnSync } from 'node:child_process';
const pinned = spawnSync('node', ['--version'], { encoding: 'utf8' });
process.stdout.write(execFileSync('projectcc', { encoding: 'utf8' }) + pinned.stderr + pinned.status);
`);
  chmodSync(join(machine, 'fake-acp'), 0o755);
  vi.stubEnv('PATH', [machine, dirname(process.execPath), process.env.PATH ?? ''].join(delimiter));
  try {
    const sent: WorkerFrame[] = [];
    const turn = createWorkerAgents({
      mcpCommand: ['worker-mcp'], lapsed: async () => capabilities,
      spawn: (_command, _args, cwd, env, budget) => spawnRunner('fake-acp', [], cwd, env, budget),
    }).turn({ jobId: '44444444-4444-4444-8444-444444444446' as JobId, runner: 'claude', send: (frame) => void sent.push(frame) });
    const projectPath = [tools, process.env.PATH ?? ''].join(delimiter);
    expect(await turn.run(root, new AbortController().signal, { PATH: projectPath })).toMatchObject({ status: 'succeeded' });
    expect(sent).toContainEqual(expect.objectContaining({ type: 'job.output', chunk: 'project-compiler\nold node\n9' }));
  } finally {
    vi.unstubAllEnvs();
  }
});
});

describe('jobs', () => {
const { root, repo, cleanup } = tempRepo();
afterAll(cleanup);
const runId = '11111111-1111-4111-8111-111111111111' as WorkspaceInput['runId'];
const jobId = (n: number) => `22222222-2222-4222-8222-22222222222${n}` as WorkspaceInput['jobId'];

// A killed child can still have a PID until init reaps it. Check the whole group for running processes.
const runningGroup = (pid: number): number => {
  const group = Number(execFileSync('ps', ['-o', 'pgid=', '-p', String(pid)], { encoding: 'utf8', timeout: 1000 }));
  expect(hostSystem().members(group)).toContain(pid);
  return group;
};

test('a cancel ends the whole install or git step before it settles, drops queued work and leaves the folder usable', async () => {
  const jobs = createWorkerJobs(join(root, 'home'));
  const runDir = join(root, 'home', 'jobs', 'runs', runId);
  const tip = sh(repo, 'rev-parse', 'HEAD');
  const file = join(root, 'full.bundle');
  await createBundle(repo, { file, ref: JOB_REF(jobId(1)), tip });
  const input = (n: number, install: string[] = []): WorkspaceInput =>
    ({ runId, jobId: jobId(n), inputCommit: tip, setup: { machine: null, workspaceCommand: install[0] ?? null, localFiles: [] }, ...(n === 1 ? { bundle: { file } } : {}) });
  const session = new AbortController();
  const ran: number[] = [];
  let started!: () => void;
  const installing = new Promise<void>((resolve) => { started = resolve; });

  const long = jobs.run(input(1, ['sleep 60 >/dev/null 2>&1 & echo $! > ../child.pid; echo up; wait']), { signal: session.signal, onOutput: () => started() },
    async () => void ran.push(1));
  const queued = jobs.run(input(2), { signal: session.signal }, async () => void ran.push(2));
  await installing;
  const installer = runningGroup(Number(read(runDir, 'child.pid')));
  jobs.cancel(jobId(2));
  jobs.cancel(jobId(1));
  await expect(long).rejects.toThrow(/abort/i);
  expect(hostSystem().members(installer)).toEqual([]);
  await expect(queued).rejects.toThrow(/abort/i);

  await jobs.run(input(3), { signal: session.signal }, async () => void ran.push(3));
  expect(ran).toEqual([3]);

  // Git starts the filter as a child of its own, which a signal to git alone leaves running.
  const filtered = commit(repo, { '.gitattributes': '*.slow filter=slow', 'a.slow': 'x' });
  const next = join(root, 'next.bundle');
  await createBundle(repo, { file: next, ref: JOB_REF(jobId(4)), tip: filtered, base: tip });
  sh(join(runDir, 'tree'), 'config', 'filter.slow.smudge', 'sleep 60 & echo $! > ../filter.pid; wait');
  const checkout = jobs.run({ ...input(4), inputCommit: filtered, bundle: { file: next, base: tip } }, { signal: session.signal }, async () => void ran.push(4));
  await expect.poll(() => read(runDir, 'filter.pid')).toMatch(/\d\n/);
  const filter = runningGroup(Number(read(runDir, 'filter.pid')));
  jobs.cancel(jobId(4));
  await expect(checkout).rejects.toThrow(/abort/i);
  expect(hostSystem().members(filter)).toEqual([]);
  expect(ran).toEqual([3]);
});
});

describe('link', () => {
const pairing = { server: 'https://relay.example', workerId: '11111111-1111-4111-8111-111111111111', credential: 'secret-credential' } as PairedWorker;
const capabilities: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 4, memoryMb: 8000, tools: [], browser: { ready: true }, webgl: { ready: true } };
const telemetry = { cpuPercent: 7, memUsedMb: 1024, memTotalMb: 8000, load1m: 0.5 };
const cancel = { type: 'job.cancel', jobId: '22222222-2222-4222-8222-222222222222' };

class FakeSocket extends EventTarget {
  readonly sent: { type: string }[] = [];
  bufferedAmount = 0;
  closed = false;
  constructor(readonly url: string) { super(); }
  send(data: string): void { this.sent.push(JSON.parse(data) as { type: string }); }
  close(): void { this.closed = true; }
  emit(type: string, data?: unknown): void {
    this.dispatchEvent(Object.assign(new Event(type), { data: JSON.stringify(data), code: 1006 }));
  }
}

beforeEach(() => vi.useFakeTimers());
afterEach(() => vi.useRealTimers());

test('authenticates first, beats while connected, drops the old session and backs off to a bound', async () => {
  const sockets: FakeSocket[] = [];
  const sessions: WorkerSession[] = [];
  const stop = new AbortController();
  const samplers: { disposed: boolean }[] = [];
  const running = runLink({
    pairing, capabilities: async () => capabilities, signal: stop.signal, log: () => undefined, openTelemetry: () => {
      const opened = { disposed: false };
      samplers.push(opened);
      return { sample: () => telemetry, dispose: () => void (opened.disposed = true) };
    },
    onFrame: (_frame, session) => void sessions.push(session),
    open: (url) => {
      const socket = new FakeSocket(url);
      sockets.push(socket);
      return socket as unknown as WebSocket;
    },
  });
  await vi.advanceTimersByTimeAsync(0);
  const first = sockets[0]!;
  expect(first.url).toBe('wss://relay.example/api/worker/link');
  first.emit('open');
  expect(first.sent).toEqual([{ type: 'auth', protocol: 1, workerId: pairing.workerId, credential: pairing.credential, capabilities }]);
  first.emit('message', { type: 'auth.ok' });
  await vi.advanceTimersByTimeAsync(5_000);
  expect(first.sent.at(-1)).toEqual({ type: 'heartbeat', telemetry });
  first.emit('message', cancel);
  expect(sessions[0]!.signal.aborted).toBe(false);
  first.emit('close');
  expect(sessions[0]!.signal.aborted).toBe(true);
  expect(samplers[0]!.disposed).toBe(true);
  await vi.advanceTimersByTimeAsync(1_000);
  expect(sockets).toHaveLength(2);
  // what the dropped session still says reaches neither connection
  sessions[0]!.send({ type: 'heartbeat' });
  expect(sockets[1]!.sent).toEqual([]);
  expect(first.sent.filter((frame) => frame.type === 'heartbeat')).toHaveLength(1);

  // never answered: each attempt times out, and the wait doubles up to 30 s
  for (const wait of [1_000, 2_000, 4_000, 8_000, 16_000, 30_000, 30_000]) {
    const before = sockets.length;
    await vi.advanceTimersByTimeAsync(10_000 + wait - 1);
    expect(sockets).toHaveLength(before);
    await vi.advanceTimersByTimeAsync(1);
    expect(sockets).toHaveLength(before + 1);
  }
  stop.abort();
  await running;
  expect(sockets.at(-1)!.closed).toBe(true);
  expect(samplers.map((opened) => opened.disposed)).toEqual(sockets.map(() => true));
  expect(vi.getTimerCount()).toBe(0);
});

test('samples CPU as the busy share across every time bucket since the last beat, with memory and load', () => {
  const core = (user: number, nice: number, sys: number, idle: number, irq: number) => ({ model: 'x', speed: 1, times: { user, nice, sys, idle, irq } });
  const snapshots = [
    [core(100, 0, 50, 850, 0), core(100, 0, 50, 850, 0)],
    // busy (user + nice + sys + irq) grows by 60 + 40 = 100 of 400 elapsed, so dropping nice or irq would change the answer
    [core(130, 10, 70, 1000, 0), core(110, 10, 50, 1000, 20)],
    [core(130, 10, 70, 1000, 0), core(110, 10, 50, 1000, 20)],
  ];
  let read = 0;
  const { sample } = createTelemetrySampler({
    cpus: () => snapshots[read++]!,
    totalmem: () => 16 * 1024 ** 3,
    availableMemory: { read: () => 4.5 * 1024 ** 3, dispose: () => undefined },
    loadavg: () => [1.23456, 0, 0],
  });
  expect(sample()).toEqual({ cpuPercent: 25, memUsedMb: 11_776, memTotalMb: 16_384, load1m: 1.23 });
  // no time elapsed between reads: reported idle rather than dividing by zero
  expect(sample().cpuPercent).toBe(0);
  // Linux's free memory is already MemAvailable and never makes the macOS sampler; macOS reads through it
  const sampler = { read: () => 400, dispose: () => undefined };
  const mac = vi.fn(() => sampler);
  expect(availableMemoryOf('linux', { freemem: () => 7, mac }).read()).toBe(7);
  expect(mac).not.toHaveBeenCalled();
  expect(availableMemoryOf('darwin', { freemem: () => 7, mac })).toBe(sampler);
});
});

describe('capture', () => {
const root = mkdtempSync(join(tmpdir(), 'relay-capture-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const PNG = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a, 1]);
const jobId = '55555555-5555-4555-8555-555555555555' as JobId;

/**
 * Main and a worker joined as the link joins them: each frame read back as the wire would, job files in one shared folder.
 * `before` runs once the worker has its screenshots, just ahead of main hearing of them.
 */
function joined(name: string, shot: Buffer, before: (end: (frame: WorkerFrame) => void) => void = () => undefined) {
  const at = join(root, name);
  const [worktree, scratch, jobDir, records] = ['worktree', 'scratch', 'job', 'records'].map((folder) => join(at, folder)) as [string, string, string, string];
  for (const folder of [worktree, scratch, jobDir, join(records, 'designs')]) mkdirSync(folder, { recursive: true });
  const loaded: string[] = [];
  const driver: BrowserDriver = {
    open: () => Promise.resolve({
      setViewport: () => Promise.resolve(), load: (source) => Promise.resolve(void loaded.push(source.kind === 'html' ? source.html : source.url)),
      evaluate: () => Promise.resolve([]), screenshot: () => Promise.resolve(shot), drainErrors: () => [{ kind: 'console_error', detail: 'x'.repeat(900) }], close: () => Promise.resolve(),
    }),
  };
  const files = {
    download: (file: string, to: string) => copyFile(join(jobDir, file), to),
    upload: (file: string, content: string) => writeFile(join(jobDir, file), content),
    uploadFile: (file: string, path: string) => copyFile(path, join(jobDir, file)),
  };
  const jobs = createRemoteJobs({
    repoDir: at, jobsDir: at,
    send: (message) => {
      if (message.type !== 'worker.job') return;
      const read = parseServerFrame(JSON.stringify(message.frame));
      if (!read.ok) throw new Error(read.reason);
      if (read.frame.type !== 'job.capture') return;
      const { captureId, request } = read.frame;
      void captureOnWorker({ captureId, request, dir: worktree, scratch, files, driver, signal: new AbortController().signal }).then(() => {
        before(hear);
        hear({ type: 'job.captured', jobId, captureId });
      });
    },
  });
  const hear = (frame: WorkerFrame): void => {
    const read = parseWorkerFrame(JSON.stringify(frame));
    if (!read.ok) throw new Error(read.reason);
    jobs.receive({ type: 'worker.job', jobId, frame: read.frame as Extract<ServerToEngine, { type: 'worker.job' }>['frame'] });
  };
  let finishing = false;
  const capture = remoteCapture({ link: jobs.open('lease', jobId, () => undefined), dir: jobDir, over: () => finishing });
  const kept = () => (existsSync(join(records, 'qa')) ? readdirSync(join(records, 'qa')) : []);
  return { capture, worktree, scratch, jobDir, records, loaded, kept, finish: () => { finishing = true; } };
}

test('remote-visual-qa-capture: main keeps the worker\'s screenshots, but none once the step or job has ended, nor anything that is no PNG', async () => {
  const main = joined('capture', PNG);
  writeFileSync(join(main.worktree, 'page.html'), '<main>built on the worker</main>');
  writeFileSync(join(main.records, 'designs/board.html'), '<main>saved on main</main>');
  const outDir = join(main.records, 'qa');

  const built = await main.capture({ target: 'page.html', root: '/main/repo', outDir, title: 'Home', viewports: ['mobile'], tints: ['dark'] }, false);
  expect(built).toEqual({
    ok: true, captures: [{ viewport: 'mobile', tint: 'dark', file: join(outDir, 'home-mobile-dark.png') }],
    issues: [{ kind: 'console_error', viewport: null, tint: null, selector: '', detail: 'x'.repeat(500) }],
  });
  expect(readFileSync(join(outDir, 'home-mobile-dark.png'))).toEqual(PNG);
  expect(await main.capture({ target: 'designs/board.html', root: main.records, outDir, viewports: ['desktop'] }, true)).toMatchObject({ ok: true });
  expect(main.loaded).toEqual(['<main>built on the worker</main>', '<main>saved on main</main>']);
  expect(main.kept().sort()).toEqual(['board-desktop.png', 'home-mobile-dark.png']);
  expect(readdirSync(main.scratch)).toEqual([]);

  expect(await main.capture({ target: 'nope.html', root: '/main/repo', outDir }, false)).toMatchObject({ ok: false, error: 'invalid_request' });
  expect(await main.capture({ target: 'designs/missing.html', root: main.records, outDir }, true)).toMatchObject({ ok: false, error: 'invalid_request' });
  expect(readdirSync(main.scratch)).toEqual([]);

  const requestFor = (records: string) => ({ target: 'page.html', root: '/main/repo', outDir: join(records, 'qa'), viewports: ['mobile' as const] });
  const page = (worktree: string) => writeFileSync(join(worktree, 'page.html'), '<main>hi</main>');

  const ended = joined('ended', PNG, (hear) => hear({ type: 'job.done', jobId, status: 'succeeded', inputCommit: 'a'.repeat(40), resultCommit: null, exitCode: null }));
  page(ended.worktree);
  await expect(ended.capture(requestFor(ended.records), false)).rejects.toThrow('The step has ended');
  // the screenshots did arrive; they are just not taken in
  expect(readdirSync(ended.jobDir)).toContain(workerCaptureFile(1, 'page-mobile.png'));
  expect(ended.kept()).toEqual([]);
  await expect(ended.capture(requestFor(ended.records), false)).rejects.toThrow('The step has ended');

  const finishing = joined('finishing', PNG, () => finishing.finish());
  page(finishing.worktree);
  await expect(finishing.capture(requestFor(finishing.records), false)).rejects.toThrow('The step has ended');
  expect(finishing.kept()).toEqual([]);

  const forged = joined('forged', Buffer.from('<svg/>'));
  page(forged.worktree);
  await expect(forged.capture(requestFor(forged.records), false)).rejects.toThrow('not a PNG');
  expect(forged.kept()).toEqual([]);
});

});

describe('tool-forward', () => {
const jobId = 'job-1' as JobId;

test('carries a large call and its answer in pieces, and refuses waiting and later calls once closed', async () => {
  const sent: Extract<WorkerFrame, { type: 'job.tool' }>[] = [];
  let arrived = (): void => undefined;
  const forward = await openToolForward(jobId, (frame) => {
    if (frame.type !== 'job.tool') return;
    sent.push(frame);
    if (frame.last) arrived();
  });
  const next = () => new Promise<void>((resolve) => { arrived = resolve; });
  const client = httpToolClient(forward.url, 'session-token');
  const signal = new AbortController().signal;
  const text = 'x'.repeat(WORKER_LIMITS.chunk * 2);

  let call = next();
  const answered = client.call('echo', { text }, signal);
  await call;
  expect(sent.length).toBeGreaterThan(1);
  expect(JSON.parse(sent.map((frame) => frame.chunk).join(''))).toEqual({ name: 'echo', arguments: { text } });
  expect(sent[0]).toMatchObject({ jobId, callId: 1, path: '/call', token: 'session-token' });
  const result = { type: 'job.tool.result', jobId, callId: 1, status: 200 } as const;
  forward.answer({ ...result, jobId: 'job-2' as JobId, chunk: 'not ours', last: true });
  forward.answer({ ...result, chunk: '{"ok":true,', last: false });
  forward.answer({ ...result, chunk: '"value":"done"}', last: true });
  expect(await answered).toEqual({ ok: true, value: 'done' });

  call = next();
  const waiting = client.call('echo', {}, signal);
  await call;
  forward.close();
  expect(await waiting).toMatchObject({ ok: false, error: expect.stringContaining('no longer valid') });
  const frames = sent.length;
  expect(await client.call('echo', {}, signal)).toMatchObject({ ok: false });
  expect(sent.length).toBe(frames);
});
});

describe('workspace', () => {
const { root, repo, cleanup } = tempRepo();
afterAll(cleanup);
const runId = '11111111-1111-4111-8111-111111111111' as WorkspaceInput['runId'];
const jobId = (n: number) => `22222222-2222-4222-8222-22222222222${n}` as WorkspaceInput['jobId'];

const noSetup = { machine: null, workspaceCommand: null, localFiles: [] };

test('checks out the exact commit, places the local files, and sets up again only for another commit or other settings', async () => {
  const home = join(root, 'home');
  const staged = join(root, 'staged');
  mkdirSync(staged);
  writeFileSync(join(staged, '.env'), 'A=1');
  mkdirSync(join(staged, 'config'));
  writeFileSync(join(staged, 'config', 'run'), 'R');
  // `config/` holds no tracked file and is not ignored: cleaning must still keep the local file inside it.
  const setup = { ...noSetup, workspaceCommand: 'echo x >> cache.log', localFiles: ['.env', 'config/run'] };
  const step = async (n: number, tip: string, base?: string, settings = setup) => {
    const file = join(root, `${n}.bundle`);
    await createBundle(repo, { file, ref: JOB_REF(jobId(n)), tip, base });
    return prepareRunWorkspace(home, { runId, jobId: jobId(n), inputCommit: tip, setup: settings, stagedFilesDir: staged, bundle: { file, base } });
  };

  const first = commit(repo, { '.gitignore': '.env\ncache.log\n', 'a.txt': 'one' });
  const { dir, stampFile } = await step(1, first);
  expect(sh(dir, 'rev-parse', 'HEAD')).toBe(first);
  expect([read(dir, '.env'), read(dir, 'cache.log')]).toEqual(['A=1', 'x\n']);
  expect(stampFile).toBe(join(home, 'jobs', 'runs', runId, 'setup.json'));

  // The same commit again: setup is skipped, while tracked edits and strays are dropped.
  writeFileSync(join(dir, 'a.txt'), 'edited');
  writeFileSync(join(dir, 'stray.txt'), 'left over');
  writeFileSync(join(dir, 'config', 'stray.txt'), 'left over');
  expect((await step(2, first)).dir).toBe(dir);
  expect([read(dir, 'a.txt'), read(dir, 'stray.txt'), read(dir, 'config/stray.txt'), read(dir, '.env'), read(dir, 'config/run'), read(dir, 'cache.log')])
    .toEqual(['one', null, null, 'A=1', 'R', 'x\n']);

  // Checks that could not run owe setup again, so a retry at the same commit sets up first.
  const workspace = await step(5, first);
  const { ran } = await runWorkerChecks({
    checks: [{ cwd: 'missing-folder', command: 'true' }], dir, logDir: workspace.logDir, env: workspace.env, stampFile,
    timeoutMs: 30_000, signal: new AbortController().signal, parallel: false,
  });
  expect(ran[0]!.result.classification).toBe('did_not_run');
  await step(6, first);
  expect(read(dir, 'cache.log')).toBe('x\nx\n');

  // A different commit runs setup again, with the files as sent now.
  writeFileSync(join(staged, '.env'), 'A=2');
  const second = commit(repo, { 'a.txt': 'two' });
  await step(3, second, first);
  expect([read(dir, '.env'), read(dir, 'cache.log')]).toEqual(['A=2', 'x\nx\nx\n']);

  // Other settings run it again at the same commit.
  await step(4, second, undefined, { ...setup, workspaceCommand: 'echo y >> cache.log' });
  expect(read(dir, 'cache.log')).toBe('x\nx\nx\ny\n');

  // The folder's own checkpointed work does not count as another commit.
  sh(dir, 'config', 'user.name', 'w');
  sh(dir, 'config', 'user.email', 'w@example.com');
  const mine = commit(dir, { 'built.txt': 'mine' });
  await checkpointWorkspace(dir, stampFile);
  await prepareRunWorkspace(home, { runId, jobId: jobId(7), inputCommit: mine, setup: { ...setup, workspaceCommand: 'echo y >> cache.log' }, stagedFilesDir: staged });
  expect(read(dir, 'cache.log')).toBe('x\nx\nx\ny\n');

  // The worker has required LFS filters but no server to fetch the object from.
  sh(dir, 'config', 'filter.lfs.smudge', 'false');
  sh(dir, 'config', 'filter.lfs.process', 'false');
  sh(dir, 'config', 'filter.lfs.required', 'true');
  const pointer = `version https://git-lfs.github.com/spec/v1\noid sha256:${'a'.repeat(64)}\nsize 42\n`;
  sh(dir, 'config', 'filter.lfs.clean', `cat >/dev/null && printf '${pointer}'`);
  // this computer's own LFS settings, if any, must not turn the image into a pointer as it is committed here
  for (const [key, value] of [['process', ''], ['clean', 'cat'], ['required', 'false']]) sh(repo, 'config', `filter.lfs.${key}`, value!);
  const bytes = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0, 0xff]);
  writeFileSync(join(repo, 'image.png'), bytes);
  const third = commit(repo, { '.gitattributes': '*.step filter=lfs\n*.png filter=lfs\n', 'part.step': pointer });
  await step(8, third, second, { ...setup, localFiles: [] });
  expect(read(dir, 'part.step')).toBe(pointer);
  for (const filter of ['clean', 'smudge', 'process']) {
    expect(sh(dir, 'config', '--local', '--get', `filter.lfs.${filter}`)).toBe('');
  }
  expect(sh(dir, 'config', '--local', '--get', 'filter.lfs.required')).toBe('false');
  const image = join(dir, 'image.png');
  expect(readFileSync(image)).toEqual(bytes);
  // Invalidate Git's stat cache without changing the image, so status must compare its contents.
  utimesSync(image, 1, 1);
  expect(sh(dir, 'status', '--porcelain')).toBe('');
  writeFileSync(join(dir, 'a.txt'), 'worker edit');
  const tip = await commitLeft(dir, 'worker edit');
  expect(sh(dir, 'diff', '--name-only', third, tip)).toBe('a.txt');
  expect(execFileSync('git', ['show', 'HEAD:image.png'], { cwd: dir })).toEqual(bytes);
});

});

describe('supervision', () => {
const root = realpathSync(mkdtempSync(join(tmpdir(), 'relay-worker-supervision-')));
const system = linuxSystem();
const groups: number[] = [];
afterAll(() => {
  for (const pgid of groups) for (const pid of system.members(pgid)) process.kill(pid, 'SIGKILL');
  rmSync(root, { recursive: true, force: true });
});

/** A detached shell with a child of its own, both ignoring SIGTERM, ready once it has printed; `leave` makes the shell exit first. */
async function tree(dir: string, leave = false): Promise<number> {
  const child = spawn('sh', ['-c', `trap '' TERM; sleep 60 & echo up; ${leave ? '' : 'wait'}`], { cwd: dir, detached: true, stdio: ['ignore', 'pipe', 'ignore'] });
  groups.push(child.pid!);
  const exited = new Promise((done) => child.once('exit', done));
  await new Promise((done) => child.stdout.once('data', done));
  if (leave) await exited;
  return child.pid!;
}

const folder = (name: string): string => {
  const path = join(root, name);
  mkdirSync(path, { recursive: true });
  return path;
};

// these run real processes, read through this machine's own `/proc`
test.runIf(process.platform === 'linux')('the next start ends the trees a killed daemon left, with or without their leader, and no other', async () => {
  const home = folder('home');
  const jobs = folder('jobs');
  const dead = createSupervision(home);
  const led = await tree(jobs);
  const orphaned = await tree(folder('jobs/run'), true);
  const elsewhere = await tree(folder('elsewhere'), true);
  const recycled = await tree(jobs);
  dead.track(led, jobs);
  dead.track(orphaned, jobs);
  dead.track(elsewhere, jobs); // the number of a noted group, now someone else's, its leader gone
  // the number of a noted group, now led by a process that started at another time
  createSupervision(home, { system: { ...system, started: () => 'an earlier process' } }).track(recycled, jobs);

  await createSupervision(home, { graceMs: 0 }).sweep();
  expect([led, orphaned].map((pgid) => system.members(pgid))).toEqual([[], []]);
  expect(system.members(elsewhere)).toHaveLength(1);
  expect(system.members(recycled)).toHaveLength(2);
  expect(readdirSync(join(home, 'supervised'))).toEqual([]);
});

test('on macOS reads identity, group members and working folders from ps and lsof', () => {
  const none = Object.assign(new Error('exit 1'), { status: 1, stdout: '' });
  const mac = darwinSystem((file, args) => {
    if (file === '/usr/sbin/lsof') return 'p4101\nfcwd\nn/private/var/w/jobs/runs/a/tree\n';
    if (args[0] === '-A') return '    1     1 Ss\n 4100  4100 Z\n 4101  4100 S+\n';
    if (args.at(-1) === '4100') return 'Sun Dec 27 14:43:30 2026    \n';
    throw none;
  });
  expect([mac.started(4100), mac.started(9)]).toEqual(['Sun Dec 27 14:43:30 2026', null]);
  expect(mac.members(4100)).toEqual([4101]);
  expect(mac.folders([4101])).toEqual(['/private/var/w/jobs/runs/a/tree']);
});
});

describe('log-ring', () => {
test('removes credentials, tokens and pairing codes before a line is kept', () => {
  const ring = createLogRing({ secrets: ['the-worker-credential'] });
  const secrets = [
    'the-worker-credential', 'abcdefgh12345678', 'hunter2pass', 'PAIRCODE123', 'ghp_abcdefghijklmnopqrstuvwxyz123456', 'sk-ant-REDACTEDabcdefghij', 'oauthcode99',
  ];
  ring.add(`failed with the-worker-credential
Authorization: Bearer abcdefgh12345678
fetching https://me:hunter2pass@example.com/repo
pairing code: PAIRCODE123
{"token":"ghp_abcdefghijklmnopqrstuvwxyz123456"}
key sk-ant-REDACTEDabcdefghij
callback /cb?code=oauthcode99&x=1
Job 1 failed: exit code 2`);
  const text = ring.tail(100).lines.join('\n');
  for (const secret of secrets) expect(text, secret).not.toContain(secret);
  expect(text).toContain('exit code 2');
});
});

describe('admin', () => {
const roots: string[] = [];
afterAll(() => roots.forEach((root) => rmSync(root, { recursive: true, force: true })));
const FOREIGN = 'owner ALL=(ALL) ALL\n';

/**
 * A rules folder of its own holding `relay` (when given) beside an owner's rule. Every command really runs on it, except
 * `chown` and `visudo`, which need root and the system's sudo: those are recorded, and `fail` makes one step fail.
 */
function machine(content: string | null, fail?: string) {
  const folder = mkdtempSync(join(tmpdir(), 'relay-sudoers-'));
  roots.push(folder);
  const file = join(folder, 'relay');
  if (content !== null) writeFileSync(file, content);
  writeFileSync(join(folder, 'owner'), FOREIGN);
  const ran: (readonly string[])[] = [];
  const run: Sudo = async (args) => {
    ran.push(args);
    if (args[0] === fail) throw new Error(`${fail} failed`);
    if (args[0] === 'chown' || args[0] === 'visudo') return '';
    return (await promisify(execFile)(args[0]!, args.slice(1))).stdout;
  };
  const left = () => ({ files: readdirSync(folder).sort(), relay: content === null ? null : readFileSync(file, 'utf8'), owner: readFileSync(join(folder, 'owner'), 'utf8') });
  return { file, ran, run, left };
}

test('the legacy rule is verified in full, then replaced by a checked, root-owned 0440 marker, the swap being the last privileged command', async () => {
  const { file, ran, run, left } = machine(`${RELAY_SUDOERS.policy}\n`);
  await dropAdmin({ run, file });
  expect(left()).toEqual({ files: ['owner', 'relay'], relay: `${RELAY_SUDOERS.marker}\n`, owner: FOREIGN });
  expect(statSync(file).mode & 0o777).toBe(0o440);
  const staging = ran.find((args) => args[0] === 'chmod')!.at(-1)!;
  expect(staging).toMatch(/\/\.relay\.[^/]+$/);
  expect(ran.filter((args) => args.includes(staging)).map((args) => args.filter((arg) => arg !== staging).join(' ')).slice(1)).toEqual([
    'chown root:root', 'chmod 0440', 'cat', 'visudo -cqf', `mv -f ${file}`,
  ]);
  expect(ran.at(-1)).toEqual(['mv', '-f', staging, file]);
});

test.each([
  ['an extra rule', `${RELAY_SUDOERS.policy}\nother ALL=(ALL) ALL\n`, undefined, 'nothing was changed'],
  ['a failed swap', RELAY_SUDOERS.policy, 'mv', 'mv failed'],
])('%s leaves the rule as it was, with no staged file', async (_name, content, fail, error) => {
  const { file, run, left } = machine(content, fail);
  const before = left();
  await expect(dropAdmin({ run, file })).rejects.toThrow(error);
  expect(left()).toEqual(before);
});
});

describe('auth', () => {
const capabilities: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false } };

function setup() {
  const started: { command: string; args: readonly string[]; cwd: string; child: ChildProcess; killed: unknown[] }[] = [];
  const sent: WorkerFrame[] = [];
  const connection = new AbortController();
  const session = { signal: connection.signal, send: (frame: WorkerFrame) => void sent.push(frame) };
  const supervised: string[] = [];
  const host = createSignInHost({
    supervise: (_pid, dir) => {
      supervised.push(dir);
      return () => void supervised.splice(supervised.indexOf(dir), 1);
    },
    capabilities: { setSignedIn: async (tool, signedIn) => ({ ...capabilities, tools: [{ name: tool as never, ready: true, signedIn }] }) },
    signedIn: async () => true,
    start: (command, args, cwd) => {
      const killed: unknown[] = [];
      // no pid, so ending it signals this fake and no real process group
      const child = Object.assign(new EventEmitter(), {
        stdin: new PassThrough(), stdout: new PassThrough(), stderr: new PassThrough(), exitCode: null, signalCode: null,
        kill: (signal: unknown) => (killed.push(signal), true),
      }) as unknown as ChildProcess;
      started.push({ command, args, cwd, child, killed });
      return child;
    },
  });
  const handle = (frame: ServerFrame) => host.handle(frame, session);
  return { started, sent, connection, handle, supervised };
}
const login = (signInId: string): ServerFrame => ({ type: 'signin.run', signInId, tool: 'codex', args: ['login', '--device-auth'] });

test('only a listed sign-in command runs, its folder removed once it ends; cancelling or losing the connection kills it', async () => {
  const { started, sent, connection, handle, supervised } = setup();
  handle({ type: 'signin.run', signInId: 'no', tool: 'codex', args: ['exec', 'rm'] });
  expect(started).toEqual([]);
  expect(sent).toEqual([{ type: 'signin.exit', signInId: 'no', code: null }]);
  sent.length = 0;

  handle(login('a'));
  const [run] = started;
  expect(run).toMatchObject({ command: 'codex', args: ['login', '--device-auth'] });
  expect(supervised).toEqual([run!.cwd]);
  const typed: string[] = [];
  run!.child.stdin!.on('data', (data) => typed.push(String(data)));
  run!.child.stdout!.emit('data', 'visit the page\n');
  handle({ type: 'signin.input', signInId: 'a', chunk: 'code\n' });
  run!.child.emit('close', 0);
  expect(sent).toEqual([{ type: 'signin.output', signInId: 'a', stream: 'stdout', chunk: 'visit the page\n' }, { type: 'signin.exit', signInId: 'a', code: 0 }]);
  expect(typed).toEqual(['code\n']);
  expect(existsSync(run!.cwd)).toBe(false);
  expect(supervised).toEqual([]);

  handle({ type: 'signin.check', signInId: 'c', tool: 'codex' });
  await vi.waitFor(() => expect(sent.at(-1)).toMatchObject({ type: 'signin.checked', signInId: 'c', capabilities: { tools: [{ name: 'codex', signedIn: true }] } }));

  for (const id of ['b', 'c']) handle(login(id));
  handle({ type: 'signin.cancel', signInId: 'b' });
  expect(started.slice(1).map((each) => each.killed)).toEqual([['SIGKILL'], []]);
  started[1]!.child.emit('close', null);
  connection.abort();
  expect(started.slice(1).map((each) => each.killed)).toEqual([['SIGKILL'], ['SIGKILL']]);
  started[2]!.child.emit('close', null);
  expect(started.filter((each) => existsSync(each.cwd))).toEqual([]);
});

});

describe('credential', () => {
const root = mkdtempSync(join(tmpdir(), 'relay-worker-cred-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const pairing = { server: 'https://relay.example', workerId: '11111111-1111-4111-8111-111111111111', credential: 'secret-credential' } as PairedWorker;

test('the credential is saved owner-only, and a file others can reach or a damaged one is refused', async () => {
  const home = join(root, 'home');
  expect(await readPairing(home)).toBeNull();
  await savePairing(home, pairing);
  await savePairing(home, pairing);
  const file = join(home, 'credential.json');
  expect(statSync(home).mode & 0o777).toBe(0o700);
  expect(statSync(file).mode & 0o777).toBe(0o600);
  expect(await readPairing(home)).toEqual(pairing);
  chmodSync(file, 0o644);
  await expect(readPairing(home)).rejects.toThrow('other users');
  chmodSync(file, 0o600);
  writeFileSync(file, `${readFileSync(file, 'utf8').trim()}oops`);
  const refused = await readPairing(home).catch((error: Error) => error.message);
  expect(refused).toContain('damaged');
  expect(refused).not.toContain(pairing.credential);
  const shared = join(root, 'shared');
  mkdirSync(join(shared, 'photos'), { recursive: true });
  mkdirSync(join(shared, 'jobs'));
  await expect(savePairing(shared, pairing)).rejects.toThrow('already holds other files');
  expect(await readPairing(shared)).toBeNull();
  expect(workerHome({ RELAY_WORKER_HOME: '/srv/w' }, '/home/me')).toBe('/srv/w');
  expect(workerHome({}, '/home/me')).toBe(join('/home/me', '.relay-worker'));
});

test('pairing uses plain HTTP only to private addresses and never follows a redirect', async () => {
  const calls: [string, RequestInit][] = [];
  const answer = (async (url: URL, init: RequestInit) => {
    calls.push([url.href, init]);
    return Response.json({ workerId: pairing.workerId, credential: pairing.credential });
  }) as unknown as typeof fetch;
  const resolves = (...addresses: string[]) => async () => addresses;
  for (const server of ['http://100.101.2.3:4170', 'http://192.168.1.5', 'http://[::1]:4170']) await redeemPairingCode(server, 'code', answer);
  await redeemPairingCode('http://box.tail.ts.net', 'code', answer, resolves('100.64.0.9'));
  expect(calls.at(-1)).toMatchObject(['http://box.tail.ts.net/api/worker/pair', { method: 'POST', redirect: 'error', body: '{"code":"code"}' }]);
  for (const [server, lookup] of [['http://8.8.8.8', resolves()], ['http://relay.example', resolves('10.0.0.1', '93.184.216.34')], ['ftp://10.0.0.1', resolves()]] as const) {
    await expect(redeemPairingCode(server, 'code', answer, lookup)).rejects.toThrow();
  }
  expect(calls).toHaveLength(4);
});

test('off Linux one home has one claim, whatever the temporary folder or alias, and a dead owner is taken over', async () => {
  const home = join(root, 'claimed');
  mkdirSync(home);
  const alias = join(root, 'alias');
  symlinkSync(home, alias);
  vi.stubEnv('TMPDIR', join(root, 'tmp-a'));
  const first = await claimHome(home, 'darwin');
  expect(first).not.toBeNull();
  vi.stubEnv('TMPDIR', join(root, 'tmp-b'));
  expect(await claimHome(alias, 'darwin')).toBeNull();
  vi.unstubAllEnvs();
  first!.release();
  const claim = (): string => join(home, readdirSync(home).sort().at(-1)!);
  const second = await claimHome(alias, 'darwin');
  expect(second).not.toBeNull();

  // a crash leaves the claim unreleased; its owner's ID may since belong to another process
  writeFileSync(claim(), JSON.stringify({ pid: process.pid, started: 'an earlier process' }));
  const takers = await Promise.all([claimHome(home, 'darwin'), claimHome(home, 'darwin')]);
  expect(takers.filter(Boolean)).toHaveLength(1);
  expect(readdirSync(home)).toHaveLength(1);
  takers.find(Boolean)!.release();

  writeFileSync(claim(), 'not a claim'); // unclear ownership is never taken over
  expect(await claimHome(home, 'darwin')).toBeNull();
});
});

describe('main', () => {
const root = mkdtempSync(join(realpathSync(tmpdir()), 'relay-worker-main-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const workerId = '11111111-1111-4111-8111-111111111111';

test('pairs, then starts with only its own files, clearing leftover jobs and refusing work it cannot do', async () => {
  const home = join(root, 'home');
  const sent: { type: string }[] = [];
  const stop = new AbortController();
  /** Set for the last run: the server asks twice at once for an update, as the owner and the automatic one may. */
  let askTwice = false;
  const socket = Object.assign(new EventTarget(), {
    bufferedAmount: 0,
    close: () => undefined,
    send: (data: string) => {
      const frame = JSON.parse(data) as { type: string };
      sent.push(frame);
      const reply = (message: unknown) => queueMicrotask(() => socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) })));
      if (frame.type === 'auth' && askTwice) {
        reply({ type: 'auth.ok' });
        reply({ type: 'update', requestId: 'first', version: '3.93.0' });
        reply({ type: 'update', requestId: 'second', version: '3.93.0' });
      } else if (frame.type === 'auth') {
        reply({ type: 'auth.ok' });
        reply({
          type: 'job.start', jobId: '22222222-2222-4222-8222-222222222222', runId: '33333333-3333-4333-8333-333333333333',
          inputCommit: 'a'.repeat(40), work: { kind: 'agent', runner: 'claude' },
        });
      }
      if (frame.type === 'job.done') reply({ type: 'reprobe', requestId: 'probe' });
      if (frame.type === 'reprobed') reply({ type: 'logs', requestId: 'log', lines: 50 });
      if (frame.type === 'logs_result') reply({ type: 'update', requestId: 'up', version: '3.93.0' });
      if (frame.type === 'update_result' && !askTwice) stop.abort();
    },
  });
  let probes = 0;
  const lines: string[] = [];
  const live = join(home, 'jobs', 'live');
  let second: number | undefined;
  const deps: WorkerDeps = {
    home, out: (line) => void lines.push(line), signal: stop.signal,
    stdin: (async function* () { yield 'the-code\n'; })(),
    fetch: (async () => Response.json({ workerId, credential: 'secret' })) as unknown as typeof fetch,
    probe: async () => {
      if ((probes += 1) === 1 && process.platform === 'linux') {
        // started by hand while this one runs: it must leave the live job folders alone
        mkdirSync(live);
        second = await runWorker(['run'], deps);
        expect(existsSync(live)).toBe(true);
      }
      return { os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false } };
    },
    open: () => {
      queueMicrotask(() => socket.dispatchEvent(new Event('open')));
      return socket as unknown as WebSocket;
    },
  };
  expect(await runWorker(['run'], deps)).toBe(1); // not paired yet
  const long = (async function* () { yield 'x'.repeat(65); })();
  await expect(runWorker(['pair', 'https://relay.example'], { ...deps, stdin: long })).rejects.toThrow('too long to be a pairing code');
  expect(await runWorker(['pair', 'https://relay.example'], deps)).toBe(0);
  const stale = join(home, 'jobs', 'stale');
  mkdirSync(stale, { recursive: true });
  writeFileSync(join(stale, 'left'), '');
  // what a killed daemon leaves: a job's process still running in its folder, and the note of it
  const left = spawn('sleep', ['60'], { cwd: stale, detached: true, stdio: 'ignore' });
  const ended = once(left, 'exit');
  createSupervision(home).track(left.pid, stale);
  expect(await runWorker([], deps)).toBe(0);
  expect(await ended).toEqual([null, 'SIGTERM']);
  if (process.platform === 'linux') {
    expect(second).toBe(1);
    expect(lines).toContain('A Relay worker is already running on this machine.');
  }
  expect(await runWorker([], deps)).toBe(0); // the claim ended with the run
  // installed tools are found first, and a second start does not list the folder twice
  expect(process.env.PATH!.split(delimiter).filter((folder) => folder === join(home, 'tools', 'bin'))).toHaveLength(1);
  expect(process.env.PATH!.startsWith(join(home, 'tools', 'bin'))).toBe(true);
  expect(process.env.PATH!.split(delimiter)).toEqual(expect.arrayContaining([join(home, 'tools', 'cargo', 'bin'), join(homedir(), '.cargo', 'bin'), join(homedir(), '.local', 'bin')]));
  expect(sent.map((frame) => frame.type)).toEqual(['auth', 'job.done', 'reprobed', 'logs_result', 'update_result']);
  // a daemon run from source refuses to update itself, and says so
  expect(sent.at(-1)).toMatchObject({ requestId: 'up', ok: false, error: expect.stringContaining('from source') });
  expect(probes).toBe(2); // one to connect, and the one asked for
  const log = (sent.find((frame) => frame.type === 'logs_result') as unknown as { lines: string[] }).lines.join('\n');
  for (const said of ['Connected', 'started (agent)', 'Job 22222222-2222-4222-8222-222222222222 failed', 'Probe finished']) expect(log).toContain(said);
  expect(log).not.toContain('secret');
  expect(readdirSync(home).sort()).toEqual(process.platform === 'linux' ? ['credential.json', 'jobs', 'supervised'] : ['claim.2', 'credential.json', 'jobs', 'supervised']);
  expect(readdirSync(join(home, 'supervised'))).toEqual([]);
  expect(existsSync(join(home, 'jobs', 'stale'))).toBe(false);

  // a native install updates once, tells the second request to wait, and exits for its service to start the new release
  const versions = join(root, 'install', 'versions');
  mkdirSync(join(versions, '3.92.0', 'dist'), { recursive: true });
  const script = join(versions, '3.92.0', 'dist', 'relay-worker.mjs');
  writeFileSync(script, '');
  const tarball = Buffer.from('the release');
  const sums = `${createHash('sha256').update(tarball).digest('hex')}  relay-v3.93.0.tar.gz\n`;
  const update: WorkerDeps['update'] = {
    script, env: {},
    fetch: (async (url: string) => new Response(url.endsWith('.tar.gz') ? tarball : sums)) as unknown as typeof fetch,
    extract: async (_archive, folder) => {
      mkdirSync(join(folder, 'dist', 'web'), { recursive: true });
      for (const file of ['relay-cli.mjs', 'relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'relay-worker.mjs', 'web/index.html']) writeFileSync(join(folder, 'dist', file), '');
    },
  };
  askTwice = true;
  sent.length = 0;
  expect(await runWorker([], { ...deps, signal: new AbortController().signal, update })).toBe(RESTART_EXIT_CODE);
  expect(RESTART_EXIT_CODE).toBe(75);
  expect(sent.filter((frame) => frame.type === 'update_result')).toEqual([
    { type: 'update_result', requestId: 'second', ok: false, error: expect.stringContaining('already updating'), retryable: true },
    { type: 'update_result', requestId: 'first', ok: true, error: null },
  ]);
  expect(readlinkSync(join(root, 'install', 'current'))).toBe(join(versions, '3.93.0'));
});

test('join shows the check code, waits for the owner, and saves the pairing only once approved', async () => {
  const home = join(root, 'joined');
  const answers = [
    { status: 'waiting', requestId: 'r1', secret: 's1', checkCode: 'ABC234', expiresAt: Date.now() + 600_000 }, { status: 'pending' }, null,
    { status: 'approved', workerId, credential: 'secret' },
    { status: 'waiting', requestId: 'r2', secret: 's2', checkCode: 'XYZ789', expiresAt: 9 }, { status: 'denied' },
    { status: 'waiting', requestId: 'r3', secret: 's3', checkCode: 'QRS567', expiresAt: 9 }, null,
  ];
  const asked: unknown[] = [];
  const lines: string[] = [];
  /** `null` is a server that is briefly down. */
  const reply = (answer: unknown) => (answer === null ? new Response('', { status: 502 }) : Response.json(answer));
  const deps: WorkerDeps = {
    home, out: (line) => void lines.push(line), signal: new AbortController().signal, stdin: (async function* () {})(),
    hostname: () => 'box', pause: async () => undefined,
    fetch: (async (_url: URL, init: RequestInit) => (asked.push(JSON.parse(String(init.body))), reply(answers.shift()))) as unknown as typeof fetch,
  };
  expect(await runWorker(['join', 'https://relay.example'], deps)).toBe(0);
  const poll = { op: 'poll', requestId: 'r1', secret: 's1' };
  expect(asked).toEqual([{ op: 'request', name: 'box' }, poll, poll, poll]);
  expect(lines).toContain('Check code: ABC234');
  expect(existsSync(join(home, 'credential.json'))).toBe(true);
  expect(await runWorker(['join', 'https://relay.example'], { ...deps, home: join(root, 'denied') })).toBe(1);
  expect(existsSync(join(root, 'denied', 'credential.json'))).toBe(false);
  // still down once the request has expired: it stops
  await expect(runWorker(['join', 'https://relay.example'], { ...deps, home: join(root, 'down') })).rejects.toThrow('HTTP 502');
});
});

describe('self-update', () => {
const root = mkdtempSync(join(realpathSync(tmpdir()), 'relay-self-update-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

const TARBALL = Buffer.from('the release');
const sha = (bytes: Buffer): string => createHash('sha256').update(bytes).digest('hex');
const sums = (digest: string): string => `${digest}  relay-v3.93.0.tar.gz\n`;

let install = '';
let script = '';
beforeEach(() => {
  install = mkdtempSync(join(root, 'install-'));
  const running = join(install, 'versions', '3.92.0');
  mkdirSync(join(running, 'dist'), { recursive: true });
  script = join(running, 'dist', 'relay-worker.mjs');
  writeFileSync(script, '');
  symlinkSync(running, join(install, 'current'));
});

/** GitHub as the updater sees it: the two release files, each answering `status`. */
function github(files: { tarball?: number; sums?: string; sumsStatus?: number } = {}, asked: string[] = []): typeof fetch {
  return (async (url: string) => {
    asked.push(String(url));
    const tarball = String(url).endsWith('.tar.gz');
    const status = (tarball ? files.tarball : files.sumsStatus) ?? 200;
    return new Response(status === 200 ? (tarball ? TARBALL : (files.sums ?? sums(sha(TARBALL)))) : 'no', { status });
  }) as unknown as typeof fetch;
}

const RELEASE = ['relay-cli.mjs', 'relay-server.mjs', 'relay-engine.mjs', 'relay-mcp.mjs', 'relay-worker.mjs', 'web/index.html'];

/** Unpacks a whole release, but for the `missing` file. */
const unpacksWorker = (missing?: string): SelfUpdateOptions['extract'] => async (_archive, folder) => {
  await mkdir(join(folder, 'dist', 'web'), { recursive: true });
  for (const file of RELEASE) if (file !== missing) await writeFile(join(folder, 'dist', file), 'new');
};

test('a bad, missing or untimely release changes nothing; a verified one is swapped in beside the running one and asks for a restart', async () => {
  const restart = vi.fn();
  const attempt = (options: Partial<SelfUpdateOptions>, version = '3.93.0') => selfUpdate(version, { script, fetch: github(), extract: unpacksWorker(), restart, env: {}, ...options });
  const wrong = await attempt({ fetch: github({ sums: sums('0'.repeat(64)) }) });
  expect(wrong).toMatchObject({ ok: false, error: expect.stringContaining('SHA-256 mismatch') });
  expect(wrong.retryable).toBe(false);
  expect(await attempt({ extract: unpacksWorker('relay-worker.mjs') })).toMatchObject({ ok: false, error: expect.stringContaining('dist/relay-worker.mjs') });
  // the CLI and a server here run from the same `current`
  expect(await attempt({ extract: unpacksWorker('relay-server.mjs') })).toMatchObject({ ok: false, error: expect.stringContaining('dist/relay-server.mjs') });
  // the release is still being published (or private, without a token): tried again later
  expect(await attempt({ fetch: github({ tarball: 404 }) })).toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('RELAY_GITHUB_TOKEN') });
  expect(await attempt({ fetch: github({ sumsStatus: 404 }) })).toMatchObject({ ok: false, retryable: true });
  // a job taken on while the release downloaded: the switch waits for it, before or during the swap
  expect(await attempt({ busy: () => true })).toMatchObject({ ok: false, retryable: true, error: expect.stringContaining('running jobs') });
  let checks = 0;
  expect(await attempt({ busy: () => (checks += 1) > 1 })).toMatchObject({ ok: false, retryable: true });
  expect(await attempt({}, '3.91.0')).toMatchObject({ ok: false, error: expect.stringContaining('older') });
  expect(await attempt({}, 'latest')).toMatchObject({ ok: false, error: expect.stringContaining('not a release') });
  expect(await attempt({ script: join(root, 'checkout', 'dist', 'relay-worker.mjs') })).toMatchObject({ ok: false, error: expect.stringContaining('from source') });
  expect(restart).not.toHaveBeenCalled();
  expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions', '3.92.0'));
  expect(readdirSync(join(install, 'versions')).filter((name) => name.startsWith('.'))).toEqual([]); // no staging folder left

  restart.mockClear();
  const asked: string[] = [];
  expect(await selfUpdate('v3.93.0', { script, fetch: github({}, asked), extract: unpacksWorker(), restart, env: { RELAY_REPO: 'o/r' } })).toEqual({ ok: true, error: null });
  expect(restart).toHaveBeenCalledOnce();
  expect(asked.sort()).toEqual(['SHA256SUMS.txt', 'relay-v3.93.0.tar.gz'].map((file) => `https://github.com/o/r/releases/download/v3.93.0/${file}`));
  expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions', '3.93.0'));
  expect(readdirSync(join(install, 'versions')).sort()).toEqual(['3.92.0', '3.93.0']); // no staging folder left
});

});
