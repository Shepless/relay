// M42/07: under Option B relay-mcp runs as `relay-agent` (another UID), so the token file must sit in a folder its group
// may remove entries from (`token/`, 2730), never the 2710 session folder, or the single-use unlink fails with EACCES.
import { execFileSync } from 'node:child_process';
import { chmodSync, existsSync, mkdtempSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { basename, dirname, join } from 'node:path';
import { afterEach, beforeEach, expect, test } from 'vitest';
import { provisionProviderRuntime, readToolToken, TOOL_TOKEN_FILE_VAR, TOOL_TOKEN_SHARED_VAR } from './provider-dirs';

const mode = (path: string): number => statSync(path).mode & 0o7777;
const SUDO = '/usr/bin/sudo';
const AGENT_GID = 1001;

/** Whether this host can act as `relay-agent` (the deploy image can; most dev machines cannot). */
function canSudoAgent(): boolean {
  try {
    execFileSync(SUDO, ['-n', '-u', 'relay-agent', '/usr/bin/true'], { stdio: 'ignore', timeout: 5_000 });
    return (process.getgroups?.() ?? []).includes(AGENT_GID);
  } catch {
    return false;
  }
}

let base: string;
beforeEach(() => {
  base = mkdtempSync(join(tmpdir(), 'relay-token-'));
  chmodSync(base, 0o711); // relay-agent passes through to the shared root, as through AGENT_WORK_ROOT
});
afterEach(() => rmSync(base, { recursive: true, force: true }));

test.runIf(typeof process.getgid === 'function')('the token file lives in its own 2730 token/ folder of the handoff group, under the 2710 session folder', () => {
  const gid = process.getgid!();
  const runtime = provisionProviderRuntime({ root: join(base, 'shared'), sessionId: 's', providerKey: 'agy', hostEnv: {}, home: '/nonexistent', handoff: { gid } });
  try {
    const file = runtime.writeToolToken('tok');
    expect(dirname(file)).toBe(join(runtime.dir, 'token'));
    expect(basename(file)).toMatch(/^tool-token-[0-9a-f]{32}$/);
    expect(mode(dirname(file))).toBe(0o2730);
    expect(statSync(dirname(file)).gid).toBe(gid);
    expect(mode(runtime.dir)).toBe(0o2710);
    expect(mode(file)).toBe(0o640);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file, [TOOL_TOKEN_SHARED_VAR]: String(process.getuid!()) })).toBe('tok');
    expect(existsSync(file)).toBe(false);
  } finally {
    runtime.dispose();
  }
});

test('without Option B the token folder is private (0700)', () => {
  const runtime = provisionProviderRuntime({ root: join(base, 'own'), sessionId: 's', providerKey: 'agy', hostEnv: {}, home: '/nonexistent' });
  try {
    const file = runtime.writeToolToken('tok');
    expect(mode(dirname(file))).toBe(0o700);
    expect(readToolToken({ [TOOL_TOKEN_FILE_VAR]: file })).toBe('tok');
    expect(existsSync(file)).toBe(false);
  } finally {
    runtime.dispose();
  }
});

test.runIf(canSudoAgent())('Option B: relay-agent (UID 1001) reads and unlinks the token cleanly; in the 2710 session folder it could not', () => {
  const runtime = provisionProviderRuntime({ root: join(base, 'shared'), sessionId: 's', providerKey: 'agy', hostEnv: {}, home: '/nonexistent', handoff: { gid: AGENT_GID } });
  try {
    const file = runtime.writeToolToken('tok-agent');
    const asAgent = (...args: string[]): string => execFileSync(SUDO, ['-n', '-u', 'relay-agent', '--', ...args], { encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] });
    expect(asAgent('/usr/bin/cat', '--', file)).toBe('tok-agent');
    asAgent('/usr/bin/rm', '--', file);
    expect(existsSync(file)).toBe(false);

    // the old place, beside tmp/ and cache/ in the 2710 session folder: the group cannot remove it (EACCES)
    const old = join(runtime.dir, 'tool-token-old');
    writeFileSync(old, 'tok-old', { mode: 0o640 });
    expect(() => asAgent('/usr/bin/rm', '--', old)).toThrow();
    expect(existsSync(old)).toBe(true);
  } finally {
    runtime.dispose();
  }
});
