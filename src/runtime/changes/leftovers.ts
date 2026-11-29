import { createHash } from 'node:crypto';
import * as fs from 'node:fs';
import * as os from 'node:os';
import * as path from 'node:path';
import { deleteInternalChats } from '../store/deleteChat';
import type { RuntimeLog, StoreCore } from '../store/StoreCore';

/** The scratch folder a usage reading is made in (`UsageService`): `relay-usage-` and the six characters mkdtemp adds. */
const USAGE_SCRATCH = /^relay-usage-[A-Za-z0-9]{6}$/;

/**
 * Clears what Relay's usage readings left behind before they stopped leaving anything (docs/plans/performance.md,
 * item 3): each reading was a chat of Relay's own in a scratch folder, and each left its row in the store and a record
 * (a bare git repository) of that empty folder in `recordsHome`, thousands in a few days.
 *
 * Only what is proved to be such a leftover is removed. The row must be a chat of Relay's own, not open, whose folder
 * was a usage scratch folder directly inside this computer's temporary folder and is gone. The record removed is the
 * one named for exactly that folder (as `Changes.recordOf` names it), and only if it pins nothing (no refs: a real
 * chat's record pins its snapshots). Nothing else in `recordsHome` is looked at, so a record of a folder the owner
 * works in is never touched; nor is the project's own records folder, which is elsewhere.
 */
export async function pruneLeftovers(deps: { core: StoreCore; recordsHome?: string; isLive(sessionId: string): boolean; stopped?(): boolean; log: RuntimeLog; tmpdir?: string }): Promise<{ rows: number; records: number }> {
  let tmp: string;
  try {
    tmp = await fs.promises.realpath(deps.tmpdir ?? os.tmpdir());
  } catch {
    return { rows: 0, records: 0 };
  }
  const inTmp = new Map<string, boolean>();
  const directlyInTmp = (folder: string): boolean => {
    const parent = path.dirname(folder);
    if (!inTmp.has(parent)) {
      try {
        inTmp.set(parent, fs.realpathSync(parent) === tmp);
      } catch {
        inTmp.set(parent, false);
      }
    }
    return inTmp.get(parent) === true;
  };
  const rows = deps.core
    .all<{ id: string; cwd: string }>('SELECT id, cwd FROM sessions WHERE internal = 1 AND cwd IS NOT NULL')
    .filter((row) => USAGE_SCRATCH.test(path.basename(row.cwd)) && directlyInTmp(row.cwd) && !fs.existsSync(row.cwd) && !deps.isLive(row.id));
  let records = 0;
  const gone: string[] = [];
  for (const row of rows) {
    if (deps.stopped?.()) {
      break;
    }
    if (deps.recordsHome) {
      const record = path.join(deps.recordsHome, createHash('sha256').update(path.join(tmp, path.basename(row.cwd))).digest('hex').slice(0, 20));
      if (await pinsNothing(record)) {
        await fs.promises.rm(record, { recursive: true, force: true });
        records += 1;
      }
    }
    gone.push(row.id);
  }
  let removed = 0;
  for (let at = 0; at < gone.length && !deps.stopped?.(); at += 200) {
    removed += deleteInternalChats(deps.core, gone.slice(at, at + 200));
    // (in steps, so thousands of them never hold the engine up)
    await new Promise((resolve) => setImmediate(resolve));
  }
  if (removed || records) {
    deps.log.info('runtime.leftovers_pruned', { rows: removed, records });
  }
  return { rows: removed, records };
}

/** A bare repository of Relay's that keeps no snapshot: it has a HEAD, and no ref of any kind. */
async function pinsNothing(record: string): Promise<boolean> {
  try {
    if (!(await fs.promises.stat(path.join(record, 'HEAD'))).isFile()) {
      return false;
    }
    const packed = await fs.promises.readFile(path.join(record, 'packed-refs'), 'utf8').catch(() => '');
    if (packed.split('\n').some((line) => line.trim() && !line.startsWith('#'))) {
      return false;
    }
    const refs = await fs.promises.readdir(path.join(record, 'refs'), { recursive: true, withFileTypes: true }).catch(() => []);
    return !refs.some((entry) => !entry.isDirectory());
  } catch {
    return false;
  }
}
