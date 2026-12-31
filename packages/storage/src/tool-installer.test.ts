import { existsSync } from 'node:fs';
import { chmod, mkdir, mkdtemp, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BUILT_IN_ADAPTER_PACKAGES, COPILOT_PACKAGE } from '@relay-v3/contract';
import { expect, onTestFinished, test } from 'vitest';
import { APT_SOUND_LIBS, BASE_APT_PACKAGES, installAiCli, npmToolInstallArgs } from './tool-installer';

async function freshToolsDir(): Promise<string> {
  const root = await mkdtemp(join(tmpdir(), 'relay-tools-'));
  onTestFinished(() => rm(root, { recursive: true, force: true }));
  return join(root, 'managed tools');
}

test('npm keeps the managed prefix and each requested package as separate arguments', () => {
  expect(npmToolInstallArgs('/managed tools', ['first@1', 'second'])).toEqual([
    'install', '--global', '--prefix', '/managed tools', '--no-audit', '--no-fund', 'first@1', 'second',
  ]);
});

test.each([
  ['claude', ['@anthropic-ai/claude-code', BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp']]],
  ['codex', ['@openai/codex', BUILT_IN_ADAPTER_PACKAGES['codex-acp']]],
  ['copilot', [COPILOT_PACKAGE]],
] as const)('%s installs its latest CLI and any required adapter together in a private folder', async (cli, packages) => {
  const toolsDir = await freshToolsDir();
  const calls: unknown[] = [];
  await installAiCli(cli, { toolsDir, run: async (command, args, timeout) => {
    const folder = await stat(toolsDir);
    expect(folder.isDirectory()).toBe(true);
    if (process.platform !== 'win32') expect(folder.mode & 0o777).toBe(0o700);
    calls.push([command, args, timeout]);
  } });
  expect(calls).toEqual([['npm', npmToolInstallArgs(toolsDir, packages.map((pkg) => `${pkg}@latest`)), 120_000]]);
});

test.skipIf(process.platform === 'win32')('an existing tools folder is private before npm starts', async () => {
  const toolsDir = await freshToolsDir();
  await mkdir(toolsDir);
  await chmod(toolsDir, 0o755);
  await installAiCli('claude', { toolsDir, run: async () => {
    expect((await stat(toolsDir)).mode & 0o777).toBe(0o700);
  } });
});

test('agy runs the downloaded official script into <tools>/bin and removes its temp file, even when it fails', async () => {
  const toolsDir = await freshToolsDir();
  const files: string[] = [];
  const downloads: string[] = [];
  const download = async (url: string, file: string) => void (downloads.push(url), files.push(file));
  await installAiCli('agy', { toolsDir, download, run: async (c, a) => void expect([c, ...a]).toEqual(['bash', files[0], '--dir', join(toolsDir, 'bin')]) });
  expect(downloads).toEqual(['https://antigravity.google/cli/install.sh']);
  expect(existsSync(files[0]!)).toBe(false);
  await expect(installAiCli('agy', { toolsDir, download, run: async () => Promise.reject(new Error('boom')) })).rejects.toThrow('boom');
  expect(existsSync(files[1]!)).toBe(false);
});

test('the base Debian and Ubuntu packages are git and the Chromium libraries, with the sound library named separately', () => {
  expect(BASE_APT_PACKAGES).toContain('git');
  expect(BASE_APT_PACKAGES).toContain('libnss3');
  expect(BASE_APT_PACKAGES.some((name) => name.startsWith('libasound'))).toBe(false);
  expect(APT_SOUND_LIBS).toEqual(['libasound2t64', 'libasound2']);
});
