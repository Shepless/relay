import { spawn } from 'node:child_process';
import { mkdirSync, mkdtempSync, readdirSync, realpathSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test } from 'vitest';
import { createSupervision, darwinSystem, linuxSystem } from './supervision';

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
