import { RELAY_SUDOERS, type WorkerCapabilities, type WorkerFrame } from '@relay-v3/contract';
import { execFile } from 'node:child_process';
import { mkdtempSync, readdirSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { promisify } from 'node:util';
import { afterAll, expect, test } from 'vitest';
import { createAdminDrop, dropAdmin, type Sudo } from './admin';
import { freshCapabilities } from './probe';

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
  ['an extra rule', `${RELAY_SUDOERS.policy}\nother ALL=(ALL) ALL\n`],
  ['a different rule', 'relay ALL=(ALL) ALL\n'],
  ['the marker already', `${RELAY_SUDOERS.marker}\n`],
  ['no rule file', null],
])('%s is refused with nothing written', async (_name, content) => {
  const { file, ran, run, left } = machine(content);
  const before = left();
  await expect(dropAdmin({ run, file })).rejects.toThrow('nothing was changed');
  expect(left()).toEqual(before);
  expect(ran).toEqual([['cat', file]]);
});

test.each(['visudo', 'mv'])('a failed %s leaves the rule as it was and removes the staged file', async (step) => {
  const { file, run, left } = machine(RELAY_SUDOERS.policy, step);
  await expect(dropAdmin({ run, file })).rejects.toThrow(`${step} failed`);
  expect(left()).toEqual({ files: ['owner', 'relay'], relay: RELAY_SUDOERS.policy, owner: FOREIGN });
});

test('the steps share one budget of whole positive milliseconds: once a slow step spends it, the swap is refused and the staged file removed', async () => {
  const { file, ran, run, left } = machine(`${RELAY_SUDOERS.policy}\n`);
  let clock = 0;
  const timeouts: number[] = [];
  const slow: Sudo = async (args, timeoutMs) => {
    timeouts.push(timeoutMs);
    // a sub-millisecond clock, as `performance.now()` gives
    clock += args[0] === 'visudo' ? 15_000 : 12.345;
    return run(args, timeoutMs);
  };
  await expect(dropAdmin({ run: slow, file, now: () => clock })).rejects.toThrow('took too long, so nothing was changed');
  expect(left()).toEqual({ files: ['owner', 'relay'], relay: `${RELAY_SUDOERS.policy}\n`, owner: FOREIGN });
  expect(ran.map((args) => args[0])).toEqual(['cat', 'mktemp', 'sh', 'chown', 'chmod', 'cat', 'visudo', 'rm']);
  expect(timeouts.at(-1)).toBe(2_000);
  expect(timeouts.slice(1).every((ms) => Number.isInteger(ms) && ms > 0 && ms < 15_000)).toBe(true);
});

test('drop_admin refused while installs run answers with the reason and the status asked again, running nothing', async () => {
  const found: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false }, admin: 'relay_rule' };
  const capabilities = freshCapabilities(async () => found);
  const sent: WorkerFrame[] = [];
  const sudo: string[] = [];
  const drop = createAdminDrop({
    capabilities, whenIdle: () => Promise.reject(new Error('Tools are being installed on this machine, so nothing was changed')),
    run: async (args) => {
      sudo.push(args.join(' '));
      return '';
    },
    probe: async () => 'relay_rule', log: () => undefined,
  });
  drop.handle({ type: 'drop_admin', requestId: 'r' }, { signal: new AbortController().signal, send: (frame) => void sent.push(frame) });
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ type: 'admin_dropped', ok: false, error: 'Tools are being installed on this machine, so nothing was changed', capabilities: { admin: 'relay_rule' } });
  expect(sudo).toEqual([]);
});

test('drop_admin waits until admitted, then answers with the admin status asked again, and keeps it, even when an expired scan fails', async () => {
  let scans = 0;
  let clock = 0;
  const cached: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false }, admin: 'relay_rule' };
  const capabilities = freshCapabilities(async () => ((scans += 1) === 1 ? cached : Promise.reject(new Error('no temporary folder'))), () => clock);
  await capabilities();
  clock = 2 * 60 * 60 * 1_000; // the last full scan is now too old to be answered without scanning again
  const sent: WorkerFrame[] = [];
  const session = { signal: new AbortController().signal, send: (frame: WorkerFrame) => void sent.push(frame) };
  let release = (): void => undefined;
  const held = new Promise<void>((done) => void (release = done));
  // a machine where every step works: the rule, then the staged marker, read back as written
  const staging = '/etc/sudoers.d/.relay.abc';
  const outputs: Record<string, string> = { [`cat ${RELAY_SUDOERS.file}`]: `${RELAY_SUDOERS.policy}\n`, [`cat ${staging}`]: `${RELAY_SUDOERS.marker}\n`, mktemp: `${staging}\n` };
  const sudo: string[] = [];
  const run: Sudo = async (args) => {
    sudo.push(args.join(' '));
    return outputs[args.slice(0, 2).join(' ')] ?? outputs[args[0]!] ?? '';
  };
  const drop = createAdminDrop({ capabilities, whenIdle: (work) => held.then(work), run, probe: async () => 'none', log: () => undefined });
  expect(drop.handle({ type: 'logs', requestId: 'x', lines: 1 }, session)).toBe(false);
  expect(drop.handle({ type: 'drop_admin', requestId: 'r' }, session)).toBe(true);
  await Promise.resolve();
  expect(sudo).toEqual([]);
  release();
  await expect.poll(() => sudo.at(-1)).toBe(`mv -f ${staging} ${RELAY_SUDOERS.file}`);
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ type: 'admin_dropped', requestId: 'r', ok: true, error: null, capabilities: { ...cached, admin: 'none' } });
  // a later answer built on the last scan (such as a sign-in check) does not bring the old rule back
  expect((await capabilities.setSignedIn('claude', true)).admin).toBe('none');
  expect(scans).toBe(2);
});
