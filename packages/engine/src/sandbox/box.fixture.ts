// Test-only: never imported by a program. A job box hiding nothing real, for launcher tests.
import { sandboxCommand } from '@relay-v3/storage/sandbox';
import { mkdirSync, mkdtempSync } from 'node:fs';
import { homedir, tmpdir } from 'node:os';
import { join } from 'node:path';
import { openBox, type JobBox } from './box';

/** Whether this machine can enforce a box (a launch is wrapped) rather than run unboxed. */
export const canEnforce = (): boolean => sandboxCommand({ protect: [], read: [], write: [] }, '/bin/true', [], {}) !== null;

/**
 * A writable box for `workDir`. Its Home, temp folder and git config live in `siteDir` (the caller removes it), outside
 * the shared temp folder where this machine enforces a box: a box refuses Relay's own files under a writable folder.
 */
export function testBox(workDir: string): JobBox & { readonly siteDir: string } {
  const parent = canEnforce() && !homedir().startsWith(tmpdir()) ? homedir() : tmpdir();
  const base = mkdtempSync(join(parent, '.relay-test-box-'));
  const realHome = join(base, 'real-home');
  mkdirSync(realHome, { recursive: true });
  const box = openBox({
    homeDir: join(base, 'data', 'home'), tempRoot: join(base, 'data', 'tmp'), gitConfigPath: join(base, 'data', 'gitconfig'),
    realHome, dataRoot: join(base, 'data'), secretRoots: [], sessionRoot: join(base, 'data', 'runtime'), protect: [], read: [], projectRecords: [], hostEnv: {},
  }, { workDir, writable: true });
  if (!box.boxed) throw new Error(box.reason);
  return Object.assign(box, { siteDir: base });
}
