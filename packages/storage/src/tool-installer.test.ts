import { existsSync } from 'node:fs';
import { expect, test } from 'vitest';
import { APT_SOUND_LIBS, BASE_APT_PACKAGES, installAiCli } from './tool-installer';

test('npm CLIs install their latest release into the tools prefix with no admin rights, so installing again upgrades', async () => {
  const calls: string[] = [];
  for (const cli of ['claude', 'codex', 'copilot'] as const) await installAiCli(cli, { toolsDir: '/t', run: async (c, a, ms) => void calls.push(`${c} ${a.join(' ')} ${ms}`) });
  expect(calls).toEqual(['@anthropic-ai/claude-code', '@openai/codex', '@github/copilot'].map((pkg) => `npm install --global --prefix /t --no-audit --no-fund ${pkg}@latest 120000`));
});

test('agy runs the downloaded official script into <tools>/bin and removes its temp file, even when it fails', async () => {
  const files: string[] = [];
  const downloads: string[] = [];
  const download = async (url: string, file: string) => void (downloads.push(url), files.push(file));
  await installAiCli('agy', { toolsDir: '/t', download, run: async (c, a) => void expect([c, a[0], ...a.slice(1)]).toEqual(['bash', files[0], '--dir', '/t/bin']) });
  expect(downloads).toEqual(['https://antigravity.google/cli/install.sh']);
  expect(existsSync(files[0]!)).toBe(false);
  await expect(installAiCli('agy', { toolsDir: '/t', download, run: async () => Promise.reject(new Error('boom')) })).rejects.toThrow('boom');
  expect(existsSync(files[1]!)).toBe(false);
});

test('the base Debian and Ubuntu packages are git and the Chromium libraries, with the sound library named separately', () => {
  expect(BASE_APT_PACKAGES).toContain('git');
  expect(BASE_APT_PACKAGES).toContain('libnss3');
  expect(BASE_APT_PACKAGES.some((name) => name.startsWith('libasound'))).toBe(false);
  expect(APT_SOUND_LIBS).toEqual(['libasound2t64', 'libasound2']);
});
