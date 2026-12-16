import { expect, test } from 'vitest';
import { effectiveProviderKey, parsePackageSpec } from './launch-package';

const launch = (command: string, args: string[] = []) => ({ command, args, env: {} });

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
