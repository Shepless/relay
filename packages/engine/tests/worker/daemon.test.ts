import { BUILT_IN_ADAPTER_PACKAGES, RELAY_SUDOERS, type ServerFrame, type WorkerCapabilities, type WorkerFrame } from '@relay-v3/contract';
import { npmToolInstallArgs } from '@relay-v3/storage/tool-installer';
import { build } from 'esbuild';
import { type ChildProcess, execFile, spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { EventEmitter, once } from 'node:events';
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readdirSync, readFileSync, readlinkSync, realpathSync, rmSync, statSync, symlinkSync, writeFileSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, readdir, rm, utimes, writeFile } from 'node:fs/promises';
import { homedir, tmpdir } from 'node:os';
import { delimiter, join } from 'node:path';
import { PassThrough } from 'node:stream';
import { promisify } from 'node:util';
import { afterAll, beforeEach, describe, expect, test, vi } from 'vitest';
import type { BrowserDriver, BrowserPage } from '../../src/visual-qa/types';
import { createAdminDrop, dropAdmin, type Sudo } from '../../src/worker/admin';
import { createSignInHost } from '../../src/worker/auth';
import { claimHome, type PairedWorker, readPairing, savePairing, workerHome } from '../../src/worker/credential';
import { createToolInstalls } from '../../src/worker/install';
import { runWorker, type WorkerDeps } from '../../src/worker/main';
import { freshCapabilities, probeCapabilities, type ProbeRun, sweepWorkerEnvironments } from '../../src/worker/probe';
import { RESTART_EXIT_CODE, selfUpdate, type SelfUpdateOptions } from '../../src/worker/self-update';
import { createSupervision } from '../../src/worker/supervision';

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

test('only a listed sign-in command runs; its output goes back, the code goes in and its folder is removed', async () => {
  const { started, sent, handle, supervised } = setup();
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
});

test('cancelling ends that program, and losing the connection ends every one', () => {
  const { started, connection, handle } = setup();
  for (const id of ['a', 'b', 'c']) handle(login(id));
  handle({ type: 'signin.cancel', signInId: 'a' });
  expect(started.map((each) => each.killed)).toEqual([['SIGKILL'], [], []]);
  started[0]!.child.emit('close', null);
  connection.abort();
  expect(started.map((each) => each.killed)).toEqual([['SIGKILL'], ['SIGKILL'], ['SIGKILL']]);
  for (const each of started.slice(1)) each.child.emit('close', null);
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

describe('install', () => {
const home = mkdtempSync(join(tmpdir(), 'relay-install-'));
afterAll(() => rmSync(home, { recursive: true, force: true }));

test('installs allow-listed packages into the tools folder one at a time, then re-probes and reports each', async () => {
  const found: WorkerCapabilities = { os: 'linux', arch: 'x64', cpuCores: 1, memoryMb: 1, tools: [], browser: { ready: false }, webgl: { ready: false } };
  let probes = 0;
  const capabilities = freshCapabilities(async () => ({ ...found, cpuCores: (probes += 1) }));
  await capabilities();
  const ran: (readonly string[])[] = [];
  const running: { done: () => void; fail: (error: Error) => void }[] = [];
  const installs = createToolInstalls({
    home, capabilities,
    run: (_command, args) => new Promise((done, fail) => void (ran.push(args), running.push({ done: () => done(''), fail }))),
  });
  const sent: WorkerFrame[] = [];
  const session = { signal: new AbortController().signal, send: (frame: WorkerFrame) => void sent.push(frame) };

  expect(installs.handle({ type: 'logs', requestId: 'x', lines: 1 }, session)).toBe(false);
  installs.handle({ type: 'install_tool', requestId: 'a', tool: 'claude' }, session);
  installs.handle({ type: 'install_tool', requestId: 'b', tool: 'codex' }, session);
  // other admin work (dropping the admin rule) is refused, unrun, while installs are queued, and runs once they end
  let adminWork = false;
  await expect(installs.whenIdle(async () => void (adminWork = true))).rejects.toThrow('nothing was changed');
  await vi.waitFor(() => expect(running).toHaveLength(1));
  expect(adminWork).toBe(false);
  const toolsDir = join(home, 'tools');
  expect(ran).toEqual([npmToolInstallArgs(toolsDir, ['@anthropic-ai/claude-code@latest', `${BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp']}@latest`])]);

  running[0]!.done();
  await vi.waitFor(() => expect(running).toHaveLength(2));
  running[1]!.fail(new Error(`npm failed (exit 1): ${'x'.repeat(600)} E404`));
  await vi.waitFor(() => expect(sent).toHaveLength(2));
  expect(ran[1]).toEqual(npmToolInstallArgs(toolsDir, ['@openai/codex@latest', `${BUILT_IN_ADAPTER_PACKAGES['codex-acp']}@latest`]));
  expect(sent[0]).toMatchObject({ type: 'tool_installed', requestId: 'a', tool: 'claude', ok: true, error: null });
  await installs.whenIdle(async () => void (adminWork = true));
  expect(adminWork).toBe(true);
  expect(sent[1]).toMatchObject({ requestId: 'b', tool: 'codex', ok: false, error: expect.stringMatching(/^….*E404$/) });
  expect((sent[1] as Extract<WorkerFrame, { type: 'tool_installed' }>).error).toHaveLength(500);
  expect(probes).toBeGreaterThan(1);
});

type Result = Extract<WorkerFrame, { type: 'provision_result' }>['results'][number];

/** Provisions on a fake machine: `ready` tools are already probed ready, and `fail` names commands that error. */
async function provisionOn(options: { platform: NodeJS.Platform; uid: number; ready?: string[]; fail?: string[]; osId?: string; unusable?: string[] }, tools?: string[]) {
  const commands: string[] = [];
  const scan = (): WorkerCapabilities => {
    // before the first install every wanted tool is missing; after it, all but `unusable` work
    const after = commands.length > 0;
    const works = (name: string) => (options.ready ?? []).includes(name) || (after && !(options.unusable ?? []).includes(name));
    return {
      os: options.platform, arch: 'x64', cpuCores: 1, memoryMb: 1, browser: { ready: works('browser') }, webgl: { ready: false },
      tools: [...new Set([...(options.ready ?? []), ...(tools ?? [])])].map((name) => ({ name, ready: works(name) })),
    };
  };
  const capabilities = freshCapabilities(async () => scan());
  const downloads: string[] = [];
  const folders: string[] = [];
  let exposed = 0;
  const installs = createToolInstalls({
    home, capabilities, platform: options.platform, uid: options.uid, osId: async () => options.osId ?? 'ubuntu',
    exists: async () => true, installed: () => void (exposed += 1),
    download: async (url, file) => void (downloads.push(url), folders.push(file)),
    run: async (command, args) => {
      const line = [command, ...args].map((part) => (part.includes('relay-installer-') ? '<script>' : part)).join(' ');
      commands.push(line);
      if (options.fail?.some((bad) => line.startsWith(bad))) throw new Error(`${command} could not be started: ENOENT`);
      return command === 'npx' ? `chrome-headless-shell@1 ${home}/tools/browsers/chrome-headless-shell\n` : '';
    },
  });
  const sent: WorkerFrame[] = [];
  installs.handle({ type: 'provision', requestId: 'p', ...(tools ? { tools: tools as never } : {}) }, { signal: new AbortController().signal, send: (frame) => void sent.push(frame) });
  await vi.waitFor(() => expect(sent).toHaveLength(1));
  const { results, ok } = sent[0] as Extract<WorkerFrame, { type: 'provision_result' }>;
  return { results, ok, commands, downloads, folders, exposed };
}

test('agy is installed by the official script with no admin rights, and its temporary file is removed afterwards', async () => {
  const { commands, downloads, folders } = await provisionOn({ platform: 'darwin', uid: 501 }, ['agy']);
  expect(downloads).toEqual(['https://antigravity.google/cli/install.sh']);
  expect(commands.filter((line) => !line.endsWith('--version'))).toEqual([`bash <script> --dir ${join(home, 'tools', 'bin')}`]);
  expect(existsSync(folders[0]!)).toBe(false);
});

test('root uses the package manager directly and skips tools already ready', async () => {
  const { results, ok, commands, exposed } = await provisionOn({ platform: 'linux', uid: 0, ready: ['git', 'claude', 'codex', 'agy'] }, ['git', 'python3', 'openscad', 'claude']);
  expect(results).toEqual<Result[]>([
    { tool: 'git', status: 'already_ready', error: null }, { tool: 'python3', status: 'installed', error: null },
    { tool: 'openscad', status: 'installed', error: null }, { tool: 'claude', status: 'already_ready', error: null },
  ]);
  expect(ok).toBe(true);
  // the package lists are refreshed once per provision, as fresh containers ship none
  expect(commands.filter((line) => line.startsWith('env '))).toEqual([
    'env DEBIAN_FRONTEND=noninteractive apt-get update', 'env DEBIAN_FRONTEND=noninteractive apt-get install -y python3 python3-venv',
    'env DEBIAN_FRONTEND=noninteractive apt-get install -y openscad',
  ]);
  expect(exposed).toBe(2);
});

test('a user with passwordless sudo goes through sudo, and one without says admin access is needed', async () => {
  const withSudo = await provisionOn({ platform: 'linux', uid: 1000 }, ['git']);
  expect(withSudo.commands).toContain('sudo -n env DEBIAN_FRONTEND=noninteractive apt-get install -y git');
  const without = await provisionOn({ platform: 'linux', uid: 1000, fail: ['sudo'] }, ['git', 'claude']);
  expect(without.ok).toBe(false);
  expect(without.results[0]).toMatchObject({ tool: 'git', status: 'failed', error: expect.stringMatching(/run this as root .*: apt-get install -y git$/) });
  expect(without.results[1]).toMatchObject({ tool: 'claude', status: 'installed' }); // one failure does not stop the rest
});

test('a Linux machine with no package manager is told so', async () => {
  const { results } = await provisionOn({ platform: 'linux', uid: 0, fail: ['apt-get', 'dnf'] }, ['git']);
  expect(results[0]).toMatchObject({ status: 'failed', error: expect.stringContaining('no supported package manager') });
});

test('macOS uses Homebrew, links the OpenSCAD app, and rust goes into the tools folder', async () => {
  const { commands } = await provisionOn({ platform: 'darwin', uid: 501 }, ['git', 'python3', 'openscad', 'cargo']);
  expect(commands.filter((line) => line.startsWith('brew install'))).toEqual(['brew install git', 'brew install python@3', 'brew install --cask openscad']);
  expect(commands).toContain('sh <script> -y --no-modify-path --profile minimal');
  expect(readlinkSync(join(home, 'tools', 'bin', 'openscad'))).toBe('/Applications/OpenSCAD.app/Contents/MacOS/OpenSCAD');
});

test('a Linux user without admin still gets rust, and a browser from the headless-shell download linked into the tools folder', async () => {
  const { results, commands } = await provisionOn({ platform: 'linux', uid: 1000, fail: ['sudo', 'cc'], unusable: ['cargo'] }, ['cargo', 'browser']);
  // rust installed cleanly but cannot build without the linker admin access would have brought
  expect(results).toEqual<Result[]>([
    { tool: 'cargo', status: 'failed', error: expect.stringMatching(/^installed but not usable: it needs a C linker, .*passwordless admin access/) },
    { tool: 'browser', status: 'installed', error: null },
  ]);
  expect(commands).toContain('npx --yes @puppeteer/browsers install chrome-headless-shell@stable --path ' + join(home, 'tools', 'browsers'));
  expect(readlinkSync(join(home, 'tools', 'bin', 'chrome-headless-shell'))).toBe(join(home, 'tools', 'browsers', 'chrome-headless-shell'));
});

test('a browser that cannot start without admin names the root command for its package manager, with the older apt fallback', async () => {
  const fedora = await provisionOn({ platform: 'linux', uid: 1000, fail: ['sudo', 'apt-get'], unusable: ['browser'] }, ['browser']);
  expect(fedora.results[0]!.error).toMatch(/run this as root .*: dnf install -y chromium$/);
  const ubuntu = await provisionOn({ platform: 'linux', uid: 1000, fail: ['sudo'], unusable: ['browser'] }, ['browser']);
  expect(ubuntu.results[0]!.error).toMatch(/libgbm1 libasound2t64 \|\| apt-get install -y libnss3 .* libgbm1 libasound2$/);
});

test('Debian installs its own Chromium, Ubuntu avoids the Snap one', async () => {
  const debian = await provisionOn({ platform: 'linux', uid: 0, osId: 'debian' }, ['browser']);
  expect(debian.commands).toContain('env DEBIAN_FRONTEND=noninteractive apt-get install -y chromium');
  const ubuntu = await provisionOn({ platform: 'linux', uid: 0 }, ['browser']);
  expect(ubuntu.commands).not.toContain('env DEBIAN_FRONTEND=noninteractive apt-get install -y chromium');
  expect(ubuntu.commands.some((line) => line.startsWith('npx'))).toBe(true);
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

test('the daemon bundle carries only the shared execution code, no project store and no SQLite', async () => {
  const { metafile } = await build({
    entryPoints: [join(import.meta.dirname, '../../src/worker/main.ts')], bundle: true, write: false, metafile: true,
    platform: 'node', format: 'esm', logLevel: 'silent',
  });
  const inputs = Object.keys(metafile.inputs);
  expect(inputs.filter((path) => /packages\/(storage\/src\/(?!cdp\/|(?:host-memory|machine-probe|progress-deadline|tool-installer)\.ts)|server\/)|engine\/src\/(?!worker\/|visual-qa\/|execution\/|git\/(?:bundle|git)\.ts|acp\/rpc\.ts|tools\/http\.ts|pipeline\/(?:containment|run-command|log-excerpt|output-tap|proc-metrics)\.ts)/.test(path))).toEqual([]);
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
});

describe('probe', () => {
/** A machine where everything is on PATH except codex. */
const run: ProbeRun = async (command) => (command === 'codex' ? { code: 127, output: '' } : { code: 0, output: `${command} version 1.2.3
` });

function browser(webgl: boolean, closed: string[] = []): BrowserDriver {
  const page = {
    load: async () => undefined,
    evaluate: async (script: string) => (script.includes('webgl') ? webgl : 'relay-probe'),
    screenshot: async () => Buffer.from('png'),
    close: async () => void closed.push('closed'),
  } as unknown as BrowserPage;
  return { open: async () => page };
}

test('a missing browser or a browser without working 3D is reported as such', async () => {
  const closed: string[] = [];
  const flat = await probeCapabilities({ run, browser: browser(false, closed) });
  expect([flat.browser.ready, flat.webgl]).toEqual([true, { ready: false, problem: 'no working 3D context' }]);
  expect(closed).toEqual(['closed']);
  const none = await probeCapabilities({ run, browser: { open: async () => ({ unavailable: 'No Chromium is installed' }) } });
  expect([none.browser, none.webgl]).toEqual(Array(2).fill({ ready: false, problem: 'No Chromium is installed' }));
  // the server refuses an empty reason, and with it the whole connection
  const silent = await probeCapabilities({ run, browser: { open: async () => { throw new Error(''); } } });
  expect(silent.browser).toEqual({ ready: false, problem: 'couldn’t be checked on this computer' });
});

test('reconnecting reuses a recent probe and redoes an old one, which a sign-in only updates', async () => {
  let clock = 0;
  let probes = 0;
  const found = await probeCapabilities({ run, browser: browser(true) });
  const fresh = freshCapabilities(async () => (probes++, found), () => clock);
  await fresh();
  clock = 60 * 60 * 1_000;
  await fresh();
  expect(probes).toBe(1);
  clock += 1;
  const signedOut = await fresh.setSignedIn('claude', false);
  expect(signedOut.tools.find((tool) => tool.name === 'claude')).toMatchObject({ ready: true, signedIn: false });
  expect(probes).toBe(1);
  await fresh();
  expect(probes).toBe(2);

  // forced, however new the last answer is; two asking at once share one scan
  await Promise.all([fresh.refresh(), fresh.refresh()]);
  expect(probes).toBe(3);
});

test('the capabilities carry the shared tool probe, the browser, and that this worker can provision', async () => {
  const found = await probeCapabilities({ run, browser: browser(true) });
  expect([found.provision, found.projectSetup]).toEqual([true, true]);
  expect(found.diagnostics).toBe(true);
  expect(found.tools.find((tool) => tool.name === 'codex')).toEqual({ name: 'codex', ready: false, problem: 'not installed' });
  expect([found.browser, found.webgl]).toEqual([{ ready: true }, { ready: true }]);
});

test('worker-per-project-cache: startup clears the read-only flat layout and sweeps each project separately, and the scan lists the per-project folders', async () => {
  const home = await mkdtemp(join(tmpdir(), 'relay-envs-'));
  try {
    const envs = join(home, 'environments');
    const now = Date.UTC(2026, 11, 1);
    const daysAgo = (days: number) => new Date(now - days * 24 * 3_600_000);
    const tool = async (root: string, key: string, at: Date) => {
      await mkdir(join(root, key), { recursive: true });
      await writeFile(join(root, `${key}.ready`), '');
      await utimes(join(root, `${key}.ready`), at, at);
    };
    // older builds' flat layout, made read-only as those builds left it
    await tool(envs, 'flat-key', daysAgo(1));
    await writeFile(join(envs, 'flat-key', 'bin'), '');
    await chmod(join(envs, 'flat-key', 'bin'), 0o444);
    await chmod(join(envs, 'flat-key'), 0o555);
    const fresh = ['a1', 'a2', 'a3', 'a4', 'a5'];
    for (const [index, key] of fresh.entries()) await tool(join(envs, 'project-a'), key, new Date(now - (index + 1) * 3_600_000));
    await tool(join(envs, 'project-a'), 'stale', daysAgo(20));
    await tool(join(envs, 'project-b'), 'older', daysAgo(5));
    await tool(join(envs, 'project-b'), 'stale', daysAgo(20));

    await sweepWorkerEnvironments(home, () => now);
    expect((await readdir(envs)).sort()).toEqual(['project-a', 'project-b']);
    // project-a keeps its 4 newest; project-b's older but unexpired folder is not pushed out by project-a's count
    expect((await readdir(join(envs, 'project-a'))).sort()).toEqual(fresh.slice(0, 4).flatMap((key) => [key, `${key}.ready`]));
    expect((await readdir(join(envs, 'project-b'))).sort()).toEqual(['older', 'older.ready']);

    const found = await probeCapabilities({ run, browser: browser(true), home });
    expect(found.cachedEnvs?.map(({ projectId, key }) => `${projectId}/${key}`).sort())
      .toEqual([...fresh.slice(0, 4).map((key) => `project-a/${key}`), 'project-b/older']);
  } finally {
    await rm(home, { recursive: true, force: true });
  }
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

test('a verified release, named with or without a v, is unpacked beside the running one, current is swapped, and a restart is asked for', async () => {
  const restart = vi.fn();
  const asked: string[] = [];
  expect(await selfUpdate('v3.93.0', { script, fetch: github({}, asked), extract: unpacksWorker(), restart, env: { RELAY_REPO: 'o/r' } })).toEqual({ ok: true, error: null });
  expect(restart).toHaveBeenCalledOnce();
  expect(asked.sort()).toEqual(['SHA256SUMS.txt', 'relay-v3.93.0.tar.gz'].map((file) => `https://github.com/o/r/releases/download/v3.93.0/${file}`));
  expect(readlinkSync(join(install, 'current'))).toBe(join(install, 'versions', '3.93.0'));
  expect(readdirSync(join(install, 'versions')).sort()).toEqual(['3.92.0', '3.93.0']); // no staging folder left
});

test('a private release is fetched through the asset API with the token', async () => {
  const asked: { url: string; auth: string | null }[] = [];
  const api = 'https://api.github.com/repos/o/r/releases';
  const fetchFn = (async (url: string, init?: RequestInit) => {
    asked.push({ url, auth: new Headers(init?.headers).get('authorization') });
    if (url.endsWith('/tags/v3.93.0')) return Response.json({ assets: [{ name: 'relay-v3.93.0.tar.gz', url: `${api}/assets/1` }, { name: 'SHA256SUMS.txt', url: `${api}/assets/2` }] });
    return new Response(url.endsWith('/1') ? TARBALL : sums(sha(TARBALL)));
  }) as unknown as typeof fetch;
  const restart = vi.fn();
  expect(await selfUpdate('3.93.0', { script, fetch: fetchFn, extract: unpacksWorker(), restart, env: { RELAY_REPO: 'o/r', GITHUB_TOKEN: 't' } })).toEqual({ ok: true, error: null });
  expect(asked.map(({ url }) => url).sort()).toEqual([`${api}/assets/1`, `${api}/assets/2`, `${api}/tags/v3.93.0`]);
  expect(asked.every(({ auth }) => auth === 'Bearer t')).toBe(true);
});

test('nothing changes for a bad checksum, an incomplete release, a missing release, busy jobs or a copy that is not an install', async () => {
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
});

test('updating to the running release changes nothing and asks for no restart', async () => {
  const restart = vi.fn();
  expect(await selfUpdate('3.92.0', { script, restart })).toEqual({ ok: true, error: null });
  expect(restart).not.toHaveBeenCalled();
});
});
