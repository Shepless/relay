import { describe, expect, it } from 'vitest';
import { accessOf, PROVIDER_HOME_ENTRIES, SANDBOX_LEVELS, SANDBOX_MECHANISMS, sandboxCapability, type SandboxAccess, type SandboxCapability, type SandboxPolicy } from './index';

const policy: SandboxPolicy = { protect: ['/home/u'], read: ['/home/u/.config/tool'], write: ['/home/u/box', '/home/u/box/sub'] };

describe('accessOf', () => {
  it('resolves nested roots and whole-segment boundaries', () => {
    const cases: Record<string, SandboxAccess> = {
      '/home/u/box/sub/file': 'write',
      '/home/u/.config/tool/x': 'read',
      '/home/u/.ssh/id': 'none',
      '/home/u': 'none',
      '/home/user/file': 'read',
      '/home/u/boxes/file': 'none',
      '/usr/bin/git': 'read',
    };
    for (const [path, access] of Object.entries(cases)) expect(accessOf(policy, path), path).toBe(access);
  });
  it('lists both Antigravity sign-in folders', () => {
    expect(PROVIDER_HOME_ENTRIES.agy.entries).toEqual(['.gemini', '.config/antigravity']);
  });
});

describe('sandboxCapability', () => {
  it('accepts the two levels with a mechanism and rejects anything else', () => {
    const able: SandboxCapability = { level: SANDBOX_LEVELS[0], mechanism: SANDBOX_MECHANISMS[0], note: 'cannot stop truncation' };
    expect(sandboxCapability.parse(able)).toEqual(able);
    expect(sandboxCapability.parse({ level: 'unavailable', problem: 'Landlock is off' })).toEqual({ level: 'unavailable', problem: 'Landlock is off' });
    expect(sandboxCapability.safeParse({ level: 'partial' }).ok).toBe(false);
    expect(sandboxCapability.safeParse({ level: 'available', mechanism: 'bubblewrap' }).ok).toBe(false);
  });
});
