import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, expect, test } from 'vitest';
import type { PreviewConfig } from '@relay-v3/contract';
import { ConsoleAdapter } from './console';
import { NODE, SILENT } from './fixture';

const adapter = new ConsoleAdapter();
let folders: string[] = [];
afterEach(async () => {
  await adapter.stopAll();
  for (const folder of folders) rmSync(folder, { recursive: true, force: true });
  folders = [];
});

const folder = (): string => {
  const made = realpathSync(mkdtempSync(join(tmpdir(), 'relay-console-')));
  folders.push(made);
  return made;
};
/** Prints a coloured line, the colour setting it was given and its arguments, then keeps running. */
const REPORT = `${NODE} "console.log('\\x1b[31mred\\x1b[0m FORCE=' + process.env.FORCE_COLOR + ' ' + process.argv.slice(1).join('|')); setInterval(() => {}, 1000)"`;
/** Starts a child of its own that outlives it, in the same process group, and tells its PID. */
const SPAWNER = `${NODE} "const c = require('child_process').spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore' }); c.unref(); console.log('grandchild ' + c.pid)"`;

const job = (extra: Partial<Extract<PreviewConfig, { kind: 'console' }>> = {}): PreviewConfig => ({ kind: 'console', name: 'job', command: SILENT, ...extra });
const run = (config: PreviewConfig, extra: { folder?: string; args?: string[] } = {}) => ({ config, folder: extra.folder ?? folder(), target: null, ...(extra.args ? { args: extra.args } : {}) });
const lines = async (service?: string) => (await adapter.logs('p', service === undefined ? {} : { service })).lines;
const alive = (pid: number): boolean => {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
};

test('colour codes are printed as they are, and the arguments given for one run, else the config, reach the command quoted', async () => {
  await adapter.start('p', run(job({ command: REPORT, args: ["it's", 'two words'] })));
  await expect.poll(() => lines()).toEqual(['\x1b[31mred\x1b[0m FORCE=1 it\'s|two words']);

  // arguments for this run replace the config's, and are never read by the shell
  await adapter.start('p', run(job({ command: REPORT, args: ['unused'] }), { args: ['$HOME', '; echo pwned'] }));
  await expect.poll(() => lines()).toEqual(['\x1b[31mred\x1b[0m FORCE=1 $HOME|; echo pwned']);
});

test('input is written to a running program, bounded to 4 KB, and refused once it is stopped', async () => {
  const echo = `${NODE} "process.stdin.on('data', (data) => process.stdout.write('got ' + data))"`;
  await expect(adapter.writeStdin('p', 'early')).rejects.toMatchObject({ code: 'conflict' });
  await adapter.start('p', run(job({ command: echo })));

  await adapter.writeStdin('p', 'hello');
  await expect.poll(() => lines()).toEqual(['got hello']);
  // the bound is bytes, not characters
  await expect(adapter.writeStdin('p', 'x'.repeat(4_097))).rejects.toMatchObject({ code: 'invalid' });
  await expect(adapter.writeStdin('p', '€'.repeat(1_400))).rejects.toMatchObject({ code: 'invalid' });

  await adapter.stop('p');
  await expect(adapter.writeStdin('p', 'late')).rejects.toMatchObject({ code: 'conflict' });
  expect(await lines('job')).toEqual([]);
});

test('a program that exits non-zero is failed with its code and what it said; exiting 0 or being stopped is not, and the last code is kept', async () => {
  await adapter.start('p', run(job({ command: 'echo oops >&2; exit 3' })));
  await expect.poll(async () => (await adapter.status('p')).state).toBe('failed');
  expect(await adapter.status('p')).toMatchObject({ lastExitCode: 3, lastError: 'The command exited with 3: oops', services: [{ name: 'job', state: 'failed', exitCode: 3 }] });
  // clearing the output clears what said why
  await adapter.clearLogs('p');
  expect((await adapter.status('p')).lastError).toBe('The command exited with 3');

  await adapter.start('p', run(job({ command: 'exit 4' })));
  await expect.poll(async () => (await adapter.status('p')).lastError).toBe('The command exited with 4');

  await adapter.start('p', run(job({ command: 'exit 0' })));
  await expect.poll(async () => (await adapter.status('p')).state).toBe('stopped');
  expect(await adapter.status('p')).toMatchObject({ lastExitCode: 0, lastError: null });

  // a run stopped on purpose, and one starting again, leave the last code as it was
  await adapter.start('p', run(job()));
  expect(await adapter.status('p')).toMatchObject({ state: 'running', lastExitCode: 0 });
  expect(await adapter.stop('p')).toMatchObject({ state: 'stopped', services: [], lastExitCode: 0 });
});

test('the output keeps its last 2,000 lines, cuts a line without end at 32 KB, and clears', async () => {
  const noisy = `${NODE} "for (let i = 1; i <= 2500; i++) console.log(i); process.stdout.write('y'.repeat(100000)); setInterval(() => {}, 1000)"`;
  await adapter.start('p', run(job({ command: noisy })));
  await expect
    .poll(async () => {
      const kept = await lines();
      return [kept.length, kept.filter((line) => line.length === 32_768).length, Math.max(...kept.map((line) => line.length))];
    }, { timeout: 4_000 })
    .toEqual([2_000, 3, 32_768]);

  await adapter.clearLogs('p');
  expect(await lines()).toEqual([]);
});

test('a program runs in the folder it is asked in, and one that cannot run is refused before the running program is touched', async () => {
  const dir = folder();
  mkdirSync(join(dir, 'tools'));
  writeFileSync(join(dir, 'afile'), '');
  symlinkSync(folder(), join(dir, 'link'));
  const where = `${NODE} "console.log(process.cwd()); setInterval(() => {}, 1000)"`;
  await adapter.start('p', run(job({ command: where, cwd: 'tools' }), { folder: dir }));
  await expect.poll(() => lines()).toEqual([join(dir, 'tools')]);
  const pid = (await adapter.status('p')).services?.[0]?.pid;

  const refused: [PreviewConfig, string][] = [
    [job({ cwd: '../elsewhere' }), 'outside the project'],
    [job({ cwd: 'link' }), 'outside the project'],
    [job({ cwd: 'afile' }), 'not a directory'],
    [job({ name: ' ' }), 'no name'],
    [job({ command: ' ' }), 'no command'],
    [job({ args: ['a\0b'] }), 'NUL'],
    [{ kind: 'web-process', services: [{ name: 'web', command: 'true' }] }, 'cannot run a web-process config'],
  ];
  for (const [config, message] of refused) {
    await expect(adapter.start('p', run(config, { folder: dir }))).rejects.toMatchObject({ code: 'invalid', message: expect.stringContaining(message) });
  }
  expect((await adapter.status('p')).services?.[0]?.pid).toBe(pid);
});

test('stopping all ends what a program started even when the program had exited, so nothing outlives the server', async () => {
  await adapter.start('p', run(job({ command: SPAWNER })));
  await expect.poll(async () => (await lines())[0]).toMatch(/^grandchild \d+$/);
  const grandchild = Number((await lines())[0]?.split(' ')[1]);
  await expect.poll(async () => (await adapter.status('p')).state).toBe('stopped');
  expect(alive(grandchild)).toBe(true);

  await adapter.stopAll();
  expect(alive(grandchild)).toBe(false);
});
