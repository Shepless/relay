import { expect, test } from 'vitest';
import { matchMachine } from './index';

test('matches machines by os, arch and labels', () => {
  const need = { os: ['linux', 'darwin'], arch: ['arm64'], labels: ['xcode-16', 'gpu'] };
  expect(matchMachine({ os: ['linux'] }, { os: 'linux', arch: 'x64' })).toEqual({ ok: true });
  expect(matchMachine(need, { os: 'win32', arch: 'arm64' })).toEqual({ ok: false, reason: 'unsupported_os' });
  expect(matchMachine(need, { os: 'linux', arch: 'x64' })).toEqual({ ok: false, reason: 'unsupported_arch' });
  expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu'] })).toEqual({ ok: false, reason: 'missing_label', missing: ['xcode-16'] });
  expect(matchMachine(need, { os: 'darwin', arch: 'arm64' })).toMatchObject({ missing: ['xcode-16', 'gpu'] });
  expect(matchMachine(need, { os: 'darwin', arch: 'arm64', labels: ['gpu', 'xcode-16'] })).toEqual({ ok: true });
});
