import { expect, test } from 'vitest';
import { BUILT_IN_ADAPTER_PACKAGES, BUILT_IN_RUNNER_LAUNCHES, effectiveProviderKey, isValidPackageName, parsePackageSpec } from './index';

const launch = (command: string, args: string[] = []) => ({ command, args, env: {} });

test('each built-in adapter names a valid, unpinned npm package', () => {
  for (const [command, name] of Object.entries(BUILT_IN_ADAPTER_PACKAGES)) {
    expect(isValidPackageName('npm', name)).toBe(true);
    expect(name).toBe(`@agentclientprotocol/${command}`);
  }
});

test('built-in runners use their installed ACP commands and only fall back to bare adapter packages', () => {
  expect(BUILT_IN_RUNNER_LAUNCHES).toEqual({
    claude: { installed: ['claude-agent-acp'], npx: BUILT_IN_ADAPTER_PACKAGES['claude-agent-acp'] },
    codex: { installed: ['codex-acp'], npx: BUILT_IN_ADAPTER_PACKAGES['codex-acp'] },
    agy: { installed: ['agy', 'acp'], npx: null },
  });
});

test('a generic acp launch of Copilot (its program or its npm package) is served as copilot; nothing else is renamed', () => {
  expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('/usr/local/bin/copilot', ['--acp']) })).toBe('copilot');
  expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('npx', ['-y', '@github/copilot@1.2.3', '--acp']) })).toBe('copilot');
  expect(effectiveProviderKey({ providerKey: 'acp', launch: launch('opencode', ['acp']) })).toBe('acp');
  expect(effectiveProviderKey({ providerKey: 'codex', launch: launch('copilot') })).toBe('codex');
});

test('an npx or uvx launch names its package, a pinned version and where the argument sits', () => {
  expect(parsePackageSpec(launch('npx', ['-y', '@scope/pkg@1.0.0']))).toEqual({ kind: 'npm', packageName: '@scope/pkg', version: '1.0.0', index: 1 });
  expect(parsePackageSpec(launch('uvx', ['--from', 'tool==2.0', 'tool']))).toEqual({ kind: 'uvx', packageName: 'tool', version: '2.0', index: 1 });
  expect(parsePackageSpec(launch('node', ['x.js']))).toBeNull();
});
