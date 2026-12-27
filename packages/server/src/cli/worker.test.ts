import { PassThrough } from 'node:stream';
import { expect, test } from 'vitest';
import { readSecret, workerCommand, type WorkerCliDeps } from './worker';

function cli(code = 'one-time-code', paired = true) {
  const lines: string[] = [];
  const runs: unknown[][] = [];
  const installs: string[] = [];
  const deps: WorkerCliDeps = {
    out: (line) => void lines.push(line),
    run: async (...call) => (runs.push(call), 0),
    readCode: async () => code,
    paired: () => paired,
    service: { install: async () => (installs.push('install'), null), status: async () => ({ installed: true, enabled: true, active: false }), uninstall: async () => undefined },
  };
  return { deps, lines, runs, installs };
}

test('the pairing code goes to the worker on standard input only, and is refused on the command line', async () => {
  const { deps, lines, runs } = cli();
  expect(await workerCommand(['pair', 'https://relay.example'], deps)).toBe(0);
  expect(runs).toEqual([[['pair', 'https://relay.example'], 'one-time-code']]);
  expect(await workerCommand(['pair', 'https://relay.example', 'typed-code'], deps)).toBe(1);
  expect(runs).toHaveLength(1);
  expect(lines.join('\n')).not.toMatch(/typed-code|one-time-code/);
  expect(await workerCommand(['pair', 'https://relay.example'], cli('').deps)).toBe(1);
  expect(await workerCommand(['service', 'status'], deps)).toBe(0);
  expect(lines.at(-1)).toContain('active: false');
});

test('the service is installed only on a paired machine, where the daemon can stay up', async () => {
  const unpaired = cli('', false);
  expect(await workerCommand(['service', 'install'], unpaired.deps)).toBe(1);
  expect(unpaired.installs).toEqual([]);
  expect(unpaired.lines.join('\n')).toContain('not paired');
  const paired = cli();
  expect(await workerCommand(['service', 'install'], paired.deps)).toBe(0);
  expect(paired.installs).toEqual(['install']);
  // one command: approved, then running in the background
  const joined = cli();
  expect(await workerCommand(['join', 'https://relay.example'], joined.deps)).toBe(0);
  expect(joined.runs).toEqual([[['join', 'https://relay.example']]]);
  expect(joined.installs).toEqual(['install']);
});

test('the prompt never echoes what is typed', async () => {
  const input = Object.assign(new PassThrough(), { isTTY: true });
  const output = new PassThrough();
  let shown = '';
  output.on('data', (chunk) => void (shown += String(chunk)));
  const answer = readSecret('Pairing code: ', input, output);
  input.write('secret-code\r');
  expect(await answer).toBe('secret-code');
  expect(shown).toBe('Pairing code: \n');
});
