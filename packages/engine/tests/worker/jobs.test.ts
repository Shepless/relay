import { type JobId, parseServerFrame, parseWorkerFrame, type RunId, type ServerToEngine, WORKER_LIMITS, type WorkerCapabilities, workerCaptureFile, type WorkerFrame } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { execFileSync, spawn } from 'node:child_process';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, realpathSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { copyFile, writeFile } from 'node:fs/promises';
import { availableParallelism, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, afterEach, beforeEach, describe, expect, test, vi } from 'vitest';
import { DISPATCH, dispatchProject } from '../_helpers/acp';
import { commit, read, sh, tempRepo } from '../_helpers/git';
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
import { type AgentOutcome, createWorkerAgents } from '../../src/worker/agent';
import { commitLeft } from '../../src/worker/agent-jobs';
import { captureOnWorker } from '../../src/worker/capture';
import { runWorkerChecks } from '../../src/worker/checks';
import type { PairedWorker } from '../../src/worker/credential';
import { createWorkerJobs } from '../../src/worker/jobs';
import { availableMemoryOf, createTelemetrySampler, redeemPairingCode, runLink, type WorkerSession } from '../../src/worker/link';
import { createLogRing } from '../../src/worker/log-ring';
import { probeCapabilities } from '../../src/worker/probe';
import { createSupervision, darwinSystem, hostSystem, linuxSystem } from '../../src/worker/supervision';
import { openToolForward } from '../../src/worker/tool-forward';
import { prepareRunWorkspace, type WorkspaceInput } from '../../src/worker/workspace';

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

test('refuses to start a tool whose input outgrew the bound while the way to its Relay tools was opening', async () => {
  const jobId = '44444444-4444-4444-8444-444444444445' as JobId;
  const spawn = vi.fn<typeof spawnRunner>();
  const turn = createWorkerAgents({ mcpCommand: ['worker-mcp'], lapsed: async () => capabilities, spawn }).turn({ jobId, runner: 'codex', send: vi.fn() });
  const outcome = turn.run(root, new AbortController().signal);
  turn.receive({ type: 'job.input', jobId, chunk: 'x'.repeat(16 * 1024 * 1024 + 1) });
  expect(await outcome).toMatchObject({ status: 'failed', error: expect.stringContaining('too much input') });
  expect(spawn).not.toHaveBeenCalled();
});

test('ends the turn when a line to the started tool outgrows the bound, passing on no part of it', async () => {
  const jobId = '44444444-4444-4444-8444-444444444447' as JobId;
  const written: string[] = [];
  let started = (): void => undefined;
  const ready = new Promise<void>((done) => { started = done; });
  const turn = createWorkerAgents({
    mcpCommand: ['worker-mcp'], lapsed: async () => capabilities,
    spawn: (_command, _args, cwd, env, budget) => {
      const child = spawnRunner(process.execPath, [AGENT], cwd, env, budget);
      vi.spyOn(child.stdin, 'write').mockImplementation((chunk: unknown) => written.push(String(chunk)) > 0);
      queueMicrotask(started);
      return child;
    },
  }).turn({ jobId, runner: 'claude', send: vi.fn() });
  const outcome = turn.run(root, new AbortController().signal);
  await ready;
  turn.receive({ type: 'job.input', jobId, chunk: 'x'.repeat(16 * 1024 * 1024 + 1) });
  turn.receive({ type: 'job.input', jobId, chunk: 'the tail of it\n' });
  expect(await outcome).toMatchObject({ status: 'failed', error: expect.stringContaining('longer than') });
  expect(written).toEqual([]);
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

test('plain HTTP is used only to private addresses, and pairing never follows a redirect', async () => {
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
});

describe('checks', () => {
const root = mkdtempSync(join(tmpdir(), 'relay-worker-checks-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));

test('runs each folder on a share of this machine and answers ordered, capped, counted results', async () => {
  const dir = join(root, 'tree');
  for (const folder of ['a', 'b']) mkdirSync(join(dir, folder), { recursive: true });
  const open = new Set<string>();
  let launched = 0;
  const { ran, collided } = await runWorkerChecks({
    supervise: (pid, at) => {
      const group = `${pid} ${at}`;
      open.add(group);
      launched += 1;
      expect(at).toBe(dir);
      return () => void open.delete(group);
    },
    dir, logDir: join(root, 'logs'), timeoutMs: 30_000, signal: new AbortController().signal, parallel: true, cpuCores: 2,
    checks: [
      { cwd: 'a', command: 'echo "cores=$RELAY_CPU_BUDGET"' },
      { cwd: '.', command: 'true' },
      { cwd: 'b', command: 'echo "cores=$RELAY_CPU_BUDGET"; yes filler | head -n 20000; echo "# pass 2"; echo "# fail 1"; exit 1' },
    ],
  });
  expect(ran.map(({ check, result }) => [check.cwd, result.classification])).toEqual([['a', 'passed'], ['.', 'passed'], ['b', 'tests_failed']]);
  expect([ran[0]!.result.output, ran[2]!.result.output].every((output) => output.includes('cores=1'))).toBe(true);
  expect(ran[2]!.result.output.length).toBeLessThan(13_000);
  expect(ran[2]!.result.durationMs).toBeGreaterThanOrEqual(0);
  expect(ran[2]!.result.counts).toMatchObject({ passed: 2, failed: 1 });
  expect(collided).toBe(false);
  expect(launched).toBeGreaterThanOrEqual(3); // a failed folder may be tried again alone
  expect(open.size).toBe(0);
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

test('remote-visual-qa-capture: the worker captures its own folder, or a design main sends it, and main keeps the screenshots', async () => {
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
});

test('remote-visual-qa-cutoff: nothing is kept once the step is finishing or its job has ended, nor anything that is no PNG', async () => {
  const request = (records: string) => ({ target: 'page.html', root: '/main/repo', outDir: join(records, 'qa'), viewports: ['mobile' as const] });
  const page = (worktree: string) => writeFileSync(join(worktree, 'page.html'), '<main>hi</main>');

  const ended = joined('ended', PNG, (hear) => hear({ type: 'job.done', jobId, status: 'succeeded', inputCommit: 'a'.repeat(40), resultCommit: null, exitCode: null }));
  page(ended.worktree);
  await expect(ended.capture(request(ended.records), false)).rejects.toThrow('The step has ended');
  // the screenshots did arrive; they are just not taken in
  expect(readdirSync(ended.jobDir)).toContain(workerCaptureFile(1, 'page-mobile.png'));
  expect(ended.kept()).toEqual([]);
  await expect(ended.capture(request(ended.records), false)).rejects.toThrow('The step has ended');

  const finishing = joined('finishing', PNG, () => finishing.finish());
  page(finishing.worktree);
  await expect(finishing.capture(request(finishing.records), false)).rejects.toThrow('The step has ended');
  expect(finishing.kept()).toEqual([]);

  const forged = joined('forged', Buffer.from('<svg/>'));
  page(forged.worktree);
  await expect(forged.capture(request(forged.records), false)).rejects.toThrow('not a PNG');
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

test('prepares the machine tools in the project\'s own folder before the workspace command, and keeps them across restarts', async () => {
  const project = tempRepo();
  try {
    const home = join(project.root, 'home');
    const machine = { platform: 'linux', arch: 'x64' };
    // The tool it makes is what the workspace command and the check run; each build is noted beside the tools folder.
    const script = 'mkdir -p "$TOOLS_DIR/bin" && printf \'#!/bin/sh\\necho tool-ran\\n\' > "$TOOLS_DIR/bin/mytool" && chmod +x "$TOOLS_DIR/bin/mytool" && echo built >> "$TOOLS_DIR.builds"\n';
    const setup = { machine: { command: 'sh tools.sh', path: ['bin'], os: [] }, workspaceCommand: 'mytool >> install.log', localFiles: [] };
    let n = 0;
    const step = async (tip: string, base?: string) => {
      n += 1;
      const file = join(project.root, `${n}.bundle`);
      await createBundle(project.repo, { file, ref: JOB_REF(jobId(n)), tip, base });
      return prepareRunWorkspace(home, { runId, jobId: jobId(n), inputCommit: tip, setup, projectId: 'project-1', bundle: { file, base } }, machine);
    };
    const tools = join(home, 'environments', 'project-1');
    const builds = (): string[] => readdirSync(tools).filter((name) => name.endsWith('.builds'));

    const first = commit(project.repo, { '.gitignore': 'install.log\n', 'tools.sh': script });
    const workspace = await step(first);
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\n');
    const { ran } = await runWorkerChecks({
      checks: [{ cwd: '.', command: 'mytool' }], dir: workspace.dir, logDir: workspace.logDir, env: workspace.env,
      timeoutMs: 30_000, signal: new AbortController().signal, parallel: false,
    });
    expect(ran[0]!.result.output).toContain('tool-ran');

    // A restart clears `jobs/` only: the cached tools stay and are not built again.
    rmSync(join(home, 'jobs'), { recursive: true });
    await step(first);
    expect(readFileSync(join(tools, builds()[0]!), 'utf8')).toBe('built\n');
    // The worker reports the project's cached tools.
    const probed = await probeCapabilities({ home, run: async () => ({ code: 127, output: '' }), browser: { open: async () => ({ unavailable: 'none' }) } });
    expect(probed.cachedEnvs?.map((env) => env.projectId)).toEqual(['project-1']);

    // Editing the script the command names builds the tools again, and the workspace command runs with them.
    await step(commit(project.repo, { 'tools.sh': script.replace('tool-ran', 'new-tool-ran') }), first);
    expect(read(workspace.dir, 'install.log')).toBe('tool-ran\nnew-tool-ran\n');
  } finally {
    execFileSync('chmod', ['-R', 'u+w', project.root]); // the cached tools are read-only
    project.cleanup();
  }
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

test.runIf(process.platform === 'linux')('a finished group is let go, a shutdown ends the rest, and a sweep that cannot tell fails closed', async () => {
  const home = folder('running');
  const supervision = createSupervision(home, { graceMs: 0 });
  const done = await tree(home, true);
  const live = await tree(home);
  supervision.track(done, home)();
  supervision.track(live, home);
  const blind = createSupervision(home, { system: { ...system, started: () => { throw new Error('cannot tell'); } } });
  await expect(blind.sweep()).rejects.toThrow('cannot tell');
  expect(readdirSync(join(home, 'supervised'))).toHaveLength(1);
  await supervision.stop();
  expect([done, live].map((pgid) => system.members(pgid))).toEqual([[], []]);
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
test('keeps only the latest lines within the line, length and answer limits', () => {
  const ring = createLogRing({ now: () => 0 });
  ring.add('first\n\nsecond');
  expect(ring.tail(10)).toEqual({ lines: ['1970-01-01T00:00:00.000Z first', '1970-01-01T00:00:00.000Z second'], truncated: false });
  for (let n = 0; n < WORKER_LIMITS.logLines; n += 1) ring.add(`line ${n}`);
  const all = ring.tail(WORKER_LIMITS.logLines + 5);
  expect(all.lines).toHaveLength(WORKER_LIMITS.logLines);
  expect(all).toMatchObject({ truncated: true });
  expect(all.lines[0]).toContain('line 0');
  expect(ring.tail(2).lines.map((line) => line.split(' ').slice(1).join(' '))).toEqual(['line 498', 'line 499']);

  for (let n = 0; n < 100; n += 1) ring.add('x'.repeat(5000));
  const long = ring.tail(WORKER_LIMITS.logLines);
  expect(long.lines.at(-1)).toHaveLength(WORKER_LIMITS.logLine);
  expect(long.lines.join('').length).toBeLessThanOrEqual(WORKER_LIMITS.logChars);
});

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
