import { build } from 'esbuild';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { runWorker, type WorkerDeps } from './main';
import { createSupervision } from './supervision';

const root = mkdtempSync(join(tmpdir(), 'relay-worker-main-'));
afterAll(() => rmSync(root, { recursive: true, force: true }));
const workerId = '11111111-1111-4111-8111-111111111111';

test('pairs, then starts with only its own files, clearing leftover jobs and refusing work it cannot do', async () => {
  const home = join(root, 'home');
  const sent: { type: string }[] = [];
  const stop = new AbortController();
  const socket = Object.assign(new EventTarget(), {
    bufferedAmount: 0,
    close: () => undefined,
    send: (data: string) => {
      const frame = JSON.parse(data) as { type: string };
      sent.push(frame);
      const reply = (message: unknown) => queueMicrotask(() => socket.dispatchEvent(Object.assign(new Event('message'), { data: JSON.stringify(message) })));
      if (frame.type === 'auth') {
        reply({ type: 'auth.ok' });
        reply({
          type: 'job.start', jobId: '22222222-2222-4222-8222-222222222222', runId: '33333333-3333-4333-8333-333333333333',
          inputCommit: 'a'.repeat(40), work: { kind: 'agent', runner: 'claude' },
        });
      }
      if (frame.type === 'job.done') reply({ type: 'reprobe', requestId: 'probe' });
      if (frame.type === 'reprobed') reply({ type: 'logs', requestId: 'log', lines: 50 });
      if (frame.type === 'logs_result') stop.abort();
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
  expect(sent.map((frame) => frame.type)).toEqual(['auth', 'job.done', 'reprobed', 'logs_result']);
  expect(probes).toBe(2); // one to connect, and the one asked for
  const log = (sent.at(-1) as unknown as { lines: string[] }).lines.join('\n');
  for (const said of ['Connected', 'started (agent)', 'Job 22222222-2222-4222-8222-222222222222 failed', 'Probe finished']) expect(log).toContain(said);
  expect(log).not.toContain('secret');
  expect(readdirSync(home).sort()).toEqual(process.platform === 'linux' ? ['credential.json', 'jobs', 'supervised'] : ['claim.2', 'credential.json', 'jobs', 'supervised']);
  expect(readdirSync(join(home, 'supervised'))).toEqual([]);
  expect(existsSync(join(home, 'jobs', 'stale'))).toBe(false);
});

test('the daemon bundle carries only the shared execution code, no project store and no SQLite', async () => {
  const { metafile } = await build({
    entryPoints: [join(import.meta.dirname, 'main.ts')], bundle: true, write: false, metafile: true,
    platform: 'node', format: 'esm', logLevel: 'silent',
  });
  const inputs = Object.keys(metafile.inputs);
  expect(inputs.filter((path) => /packages\/(storage\/src\/(?!cdp\/|host-memory\.ts)|server\/)|engine\/src\/(?!worker\/|visual-qa\/|execution\/|git\/(?:bundle|git)\.ts|acp\/rpc\.ts|tools\/http\.ts|pipeline\/(?:containment|run-command|log-excerpt|output-tap|proc-metrics)\.ts)/.test(path))).toEqual([]);
  expect(Object.values(metafile.inputs).flatMap((input) => input.imports).filter((from) => from.path.includes('sqlite'))).toEqual([]);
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
