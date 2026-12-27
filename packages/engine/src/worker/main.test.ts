import { build } from 'esbuild';
import { existsSync, mkdirSync, mkdtempSync, readdirSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { runWorker, type WorkerDeps } from './main';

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
      if (frame.type === 'job.done') stop.abort();
    },
  });
  const lines: string[] = [];
  const live = join(home, 'jobs', 'live');
  let second: number | undefined;
  const deps: WorkerDeps = {
    home, out: (line) => void lines.push(line), signal: stop.signal,
    stdin: (async function* () { yield 'the-code\n'; })(),
    fetch: (async () => Response.json({ workerId, credential: 'secret' })) as unknown as typeof fetch,
    probe: async () => {
      if (process.platform === 'linux') {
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
  mkdirSync(join(home, 'jobs', 'stale'), { recursive: true });
  writeFileSync(join(home, 'jobs', 'stale', 'left'), '');
  expect(await runWorker([], deps)).toBe(0);
  if (process.platform === 'linux') {
    expect(second).toBe(1);
    expect(lines).toContain('A Relay worker is already running on this machine.');
  }
  expect(await runWorker([], deps)).toBe(0); // the claim ended with the run
  expect(sent.map((frame) => frame.type)).toEqual(['auth', 'job.done']);
  expect(readdirSync(home).sort()).toEqual(['credential.json', 'jobs']);
  expect(existsSync(join(home, 'jobs', 'stale'))).toBe(false);
});

test('the daemon bundle carries no engine, no project store and no SQLite', async () => {
  const { metafile } = await build({
    entryPoints: [join(import.meta.dirname, 'main.ts')], bundle: true, write: false, metafile: true,
    platform: 'node', format: 'esm', logLevel: 'silent',
  });
  const inputs = Object.keys(metafile.inputs);
  expect(inputs.filter((path) => /packages\/(storage\/src\/(?!cdp\/)|server\/)|engine\/src\/(?!worker\/|visual-qa\/)/.test(path))).toEqual([]);
  expect(Object.values(metafile.inputs).flatMap((input) => input.imports).filter((from) => from.path.includes('sqlite'))).toEqual([]);
});
