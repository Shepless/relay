import { execFileSync } from 'node:child_process';
import { existsSync, readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { expect, test } from 'vitest';
import { ENVIRONMENT_LIMITS, matchMachine, parseEnvironment, type EnvironmentV1 } from './index';

const valid: EnvironmentV1 = {
  version: 1, os: ['linux', 'darwin'], arch: ['x64', 'arm64'], requires: ['xcode-16'],
  setup: 'tools/setup.sh', setupInputs: ['rust-toolchain.toml'], path: ['gcc/bin'], env: { JAVA_HOME: 'jdk' }, installInputs: ['package.json', 'vendor'],
};
const parse = (value: unknown) => parseEnvironment(JSON.stringify(value));

test('accepts a multi-OS custom compiler setup and a bare minimum file', () => {
  expect(parse(valid)).toEqual({ ok: true, value: valid });
  expect(parse({ version: 1, os: ['win32'] }).ok).toBe(true);
});

test.each([
  ['unknown key', { ...valid, extra: 1 }],
  ['wrong version', { ...valid, version: 2 }],
  ['no os', { ...valid, os: [] }],
  ['bad os', { ...valid, os: ['plan9'] }],
  ['bad label', { ...valid, requires: ['Not A Label'] }],
  ['too many labels', { ...valid, requires: Array.from({ length: 17 }, (_, i) => `l${i}`) }],
  ['traversal', { ...valid, setup: '../evil.sh' }],
  ['nested traversal', { ...valid, path: ['a/../../b'] }],
  ['absolute', { ...valid, setup: '/etc/passwd' }],
  ['drive path', { ...valid, setupInputs: ['C:/x'] }],
  ['backslash', { ...valid, setup: 'a\\b' }],
  ['git folder', { ...valid, installInputs: ['.git/config'] }],
  ['unnormalised', { ...valid, setup: './setup.sh' }],
  ['lowercase env name', { ...valid, env: { java_home: 'jdk' } }],
  ['denied env name', { ...valid, env: { LD_PRELOAD: 'lib' } }],
  ['env path escapes', { ...valid, env: { JAVA_HOME: '../jdk' } }],
  ['too many env vars', { ...valid, env: Object.fromEntries(Array.from({ length: 17 }, (_, i) => [`V${i}`, 'x'])) }],
  ['too many installInputs', { ...valid, installInputs: Array.from({ length: 65 }, (_, i) => `f${i}`) }],
])('rejects %s', (_name, value) => {
  expect(parse(value).ok).toBe(false);
});

test('rejects bad JSON and oversize files', () => {
  expect(parseEnvironment('{')).toMatchObject({ ok: false });
  const big = JSON.stringify({ version: 1, os: ['linux'], setup: 'a'.repeat(ENVIRONMENT_LIMITS.bytes) });
  expect(parseEnvironment(big)).toEqual({ ok: false, reason: 'relay.environment.json is larger than 16 KiB' });
});

test('matches machines by os, arch and labels', () => {
  const need = { os: ['linux', 'darwin'], arch: ['arm64'], labels: ['xcode-16', 'gpu'] };
  expect(matchMachine({ os: ['linux'] }, { os: 'linux', arch: 'x64' })).toEqual({ ok: true });
  expect(matchMachine(need, { os: 'win32', arch: 'arm64' })).toEqual({ ok: false, reason: 'unsupported_os' });
  expect(matchMachine(need, { os: 'linux', arch: 'x64' })).toEqual({ ok: false, reason: 'unsupported_arch' });
  expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu'] })).toEqual({ ok: false, reason: 'missing_label', missing: ['xcode-16'] });
  expect(matchMachine(need, { os: 'darwin', arch: 'arm64' })).toMatchObject({ missing: ['xcode-16', 'gpu'] });
  expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu', 'xcode-16'] })).toEqual({ ok: true });
});

test("the repo's own environment file parses and points at a valid POSIX sh setup script", () => {
  const root = resolve(__dirname, '../../..');
  const parsed = parseEnvironment(readFileSync(resolve(root, 'relay.environment.json'), 'utf8'));
  if (!parsed.ok) throw new Error(parsed.reason);
  expect(parsed.value.path).toEqual(['node/bin']);
  const script = resolve(root, parsed.value.setup ?? '');
  expect(existsSync(script)).toBe(true);
  expect(() => execFileSync('sh', ['-n', script])).not.toThrow();
});
