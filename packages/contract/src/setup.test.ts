import { expect, test } from 'vitest';
import { machineSetup, setupConfig, SETUP_ENV, SETUP_LIMITS } from './index';

const machine = { command: 'sh tools.sh', path: ['bin'], os: ['linux'] };
const ok = (value: unknown) => setupConfig.safeParse(value).ok;

test('a valid setup parses, and unsafe paths, bad commands and repeats are refused', () => {
  expect(ok({ machine, workspaceCommand: 'npm ci', localFiles: ['.env', 'a/b.txt'] })).toBe(true);
  expect(ok({ machine: null, workspaceCommand: null, localFiles: [] })).toBe(true);
  for (const bad of ['/etc/x', '../x', 'a/../x', '.git/config', 'a\\b', 'a\0b', 'a//b', './a']) {
    expect(ok({ machine: null, workspaceCommand: null, localFiles: [bad] }), bad).toBe(false);
  }
  expect(ok({ machine: null, workspaceCommand: null, localFiles: ['a', 'a'] })).toBe(false);
  expect(ok({ machine: null, workspaceCommand: null, localFiles: Array.from({ length: 65 }, (_, i) => `f${i}`) })).toBe(false);
  expect(machineSetup.safeParse({ ...machine, path: ['bin', 'bin'] }).ok).toBe(false);
  expect(machineSetup.safeParse({ ...machine, path: Array.from({ length: 17 }, (_, i) => `b${i}`) }).ok).toBe(false);
  expect(machineSetup.safeParse({ ...machine, os: ['linux', 'linux'] }).ok).toBe(false);
  for (const command of ['', '   ', ' x', 'a\0b', 'x'.repeat(SETUP_LIMITS.command + 1)]) {
    expect(machineSetup.safeParse({ ...machine, command }).ok, command).toBe(false);
  }
  expect(machineSetup.safeParse({ ...machine, command: 'x'.repeat(SETUP_LIMITS.command) }).ok).toBe(true);
});

test('setup scripts receive the agreed environment variable names', () => {
  expect(SETUP_ENV).toEqual({ projectRoot: 'PROJECT_ROOT', workspacePath: 'WORKSPACE_PATH', toolsDir: 'TOOLS_DIR' });
});
