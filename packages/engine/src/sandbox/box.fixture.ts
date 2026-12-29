// Test-only: never imported by a program. A job box hiding nothing real, for launcher tests.
import { realSandboxHost, sandboxCommand } from '@relay-v3/storage/sandbox';
import { spawnSync } from 'node:child_process';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBox, type JobBox } from './box';

/**
 * Whether this machine can enforce a box (a launch is wrapped) rather than run unboxed. False inside a box already
 * (`RELAY_SANDBOX`) or where a nested `/bin/sh` launch fails: a box cannot be stacked, and the tests would see exit 126.
 */
export const canEnforce = (): boolean => {
  if (process.env.RELAY_SANDBOX === '1') return false;
  const wrapped = sandboxCommand({ protect: [], read: [], write: [] }, '/bin/sh', ['-c', 'exit 0'], {});
  if (wrapped === null) return false;
  return spawnSync(wrapped.file, [...wrapped.args], { env: { ...process.env, ...wrapped.env }, stdio: 'ignore' }).status === 0;
};

/**
 * A writable box for `workDir`. Its Home, temp folder and git config live in `siteDir` (the caller removes it), outside
 * the shared temp folder where this machine enforces a box: a box refuses Relay's own files under a writable folder.
 * Where it cannot enforce, the box carries a host with no launcher, so every launch and denial check treats it as unboxed.
 */
export function testBox(workDir: string): JobBox & { readonly siteDir: string } {
  const enforced = canEnforce();
  const parent = enforced && !homedir().startsWith(tmpdir()) ? homedir() : tmpdir();
  const base = mkdtempSync(join(parent, '.relay-test-box-'));
  const realHome = join(base, 'real-home');
  mkdirSync(realHome, { recursive: true });
  const box = openBox({
    homeDir: join(base, 'data', 'home'), tempRoot: join(base, 'data', 'tmp'), gitConfigPath: join(base, 'data', 'gitconfig'),
    realHome, dataRoot: join(base, 'data'), secretRoots: [], sessionRoot: join(base, 'data', 'runtime'), protect: [], read: [], projectRecords: [], hostEnv: {},
  }, { workDir, writable: true }, enforced ? realSandboxHost : { ...realSandboxHost, platform: 'win32' });
  if (!box.boxed) throw new Error(box.reason);
  return Object.assign(box, { siteDir: base });
}
