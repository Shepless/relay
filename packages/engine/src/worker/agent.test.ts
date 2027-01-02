import { parseServerFrame, parseWorkerFrame, type JobId, type RunId, type WorkerCapabilities, type WorkerFrame } from '@relay-v3/contract';
import { BlobStore } from '@relay-v3/storage';
import { chmodSync, mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { availableParallelism, tmpdir } from 'node:os';
import { delimiter, dirname, join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { DISPATCH, dispatchProject } from '../acp/fixture';
import { remoteSpawn, type WorkerJobLink } from '../acp/remote-process';
import { AcpSession } from '../acp/session';
import { dialectFor } from '../dialects/registry';
import { spawnRunner } from '../execution/agent-launch';
import { ToolServer } from '../tools/server';
import { createWorkerAgents, type AgentOutcome } from './agent';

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
