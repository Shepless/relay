import { expect, test } from 'vitest';
import type { SandboxHost } from '@relay-v3/storage/sandbox';
import { boxDenial, denialMessage } from './denial';

// A Linux host that enforces a box; only `/private/var` is a link (to show refusals are judged canonically).
const enforcing: SandboxHost = {
  platform: 'linux', arch: 'x64', readdir: () => [], tmpdir: () => '/tmp', systemBinary: () => '/usr/bin/perl', landlockAbi: () => 3,
  realpath: (path) => (path.startsWith('/missing') ? null : path.replace(/^\/private\/var(?=\/|$)/, '/var')),
};
const box = {
  host: enforcing,
  policy: { protect: ['/home/me/.ssh'], read: ['/main/checkout'], write: ['/work/tree', '/tmp', '/var/box-home'] },
};
// Relay itself may change anything under /home and /main, never /etc.
const writable = (path: string): boolean => !path.startsWith('/etc');
const denial = (output: string, on = box): string | null => boxDenial(output, on, writable);

test.each([
  ["Error: EACCES: permission denied, open '/home/me/.npmrc'", '/home/me/.npmrc'],
  ['cat: /home/me/.ssh/id_rsa: Permission denied', '/home/me/.ssh/id_rsa'],
  ["PermissionError: [Errno 13] Permission denied: '/home/me/.netrc'", '/home/me/.netrc'],
  ["mkdir: cannot create directory '/home/me/Library/Application Support/x': Operation not permitted", '/home/me/Library/Application Support/x'],
  ['open /main/checkout/dist/a.js: permission denied', '/main/checkout/dist/a.js'],
  ["\u001b[31mEPERM: operation not permitted, mkdir '/home/me/cache'\u001b[39m", '/home/me/cache'],
])('a path the box keeps from the job is found: %s', (output, path) => {
  expect(denial(output)).toBe(path);
});

test('the first path the box refused is found even after a refusal on a path the job may change', () => {
  const output = "EACCES: permission denied, open '/tmp/fixture.log'\nsibling: /work/tree/pkg/b: Permission denied\ncat: /home/me/.ssh/id_rsa: Permission denied";
  expect(denial(output)).toBe('/home/me/.ssh/id_rsa');
});

test('refusals on paths the job may change, that the OS refuses anyway, relative paths and ordinary failures are not box denials', () => {
  for (const output of [
    "EACCES: permission denied, open '/work/tree/out/a.txt'",
    "EACCES: permission denied, open '/private/var/box-home/.cache/x'",
    "EACCES: permission denied, open '/tmp/fixture/locked'",
    'sh: 1: cannot create /etc/foo: Permission denied',
    './run.sh: Permission denied',
    '1 test failed: expected 2 to be 3',
  ]) expect(denial(output)).toBeNull();
});

test('a path never created is judged by its nearest existing folder', () => {
  const missing = { ...box, policy: { ...box.policy, write: ['/missing/tree'] } };
  expect(denial("EACCES: permission denied, open '/missing/tree/a'", missing)).toBeNull();
});

test('a host that cannot enforce a box never blames it', () => {
  expect(denial("EACCES: permission denied, open '/home/me/.npmrc'", { ...box, host: { ...enforcing, systemBinary: () => null } })).toBeNull();
});

test('the message names the blocked path in plain words', () => {
  expect(denialMessage('/home/me/.npmrc')).toContain('/home/me/.npmrc');
  expect(denialMessage('/home/me/.npmrc')).toMatch(/safety box blocked/);
});

test('a path that only reaches a protected root through a symlink is still a box denial', () => {
  const linked = { ...box, host: { ...enforcing, realpath: (path: string) => path.replace(/^\/tmp\/sym(?=\/|$)/, '/home/me/.ssh') } };
  expect(denial('cat: /tmp/sym/id_rsa: Permission denied', linked)).toBe('/tmp/sym/id_rsa');
});
