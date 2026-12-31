import { BUILT_IN_ADAPTER_PACKAGES, type WorkerCapabilities, type WorkerFrame } from '@relay-v3/contract';
import { npmToolInstallArgs } from '@relay-v3/storage/tool-installer';
import { existsSync, mkdtempSync, readlinkSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterAll, expect, test, vi } from 'vitest';
import { createToolInstalls } from './install';
import { freshCapabilities } from './probe';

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
