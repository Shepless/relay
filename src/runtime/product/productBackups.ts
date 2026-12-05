import * as fs from 'node:fs';
import * as path from 'node:path';
import { type ProductBackup, MAIN_TARGET } from '../../shared/contracts/product';
import { relativeInside } from '../../shared/contracts/changes';
import { checkDiskSpace, MIN_BACKUP_FREE_BYTES } from '../core/diskGuard';
import { BACKUP_TRIES, BACKUPS_KEPT, RUN_MS, type ProductRunsHost } from './productTypes';
import { backupSeq, insideForReal, lastLine, serviceDown, sizeOf } from './productCompose';

/** The backups of the project's data, newest first. */
export function backups(runs: ProductRunsHost, project: string): ProductBackup[] {
  const dir = runs.deps.backupsOf?.(project);
  if (!dir || !fs.existsSync(dir)) {
    return [];
  }
  return fs
    .readdirSync(dir)
    .map((id) => {
      try {
        const meta = JSON.parse(fs.readFileSync(path.join(dir, id, 'backup.json'), 'utf8')) as { at: number; why: string; bytes: number };
        return { id, at: meta.at, why: meta.why, bytes: meta.bytes };
      } catch {
        return undefined;
      }
    })
    .filter((backup): backup is ProductBackup => !!backup)
    // (two in the same millisecond: the one made second has the higher "-n" on its folder)
    .sort((a, b) => b.at - a.at || backupSeq(b.id) - backupSeq(a.id));
}

/** Whether the project has data Relay can back up: files listed in its recipe, or a backup command. */
export function backsUp(runs: ProductRunsHost, project: string): boolean {
  const { recipe } = runs.recipe(project);
  return !!runs.deps.backupsOf && !!recipe && (!!recipe.backup || !!recipe.content?.length);
}

/**
 * Backs up the project's data (B.3a): the files its recipe lists, and what its backup command writes, into a folder
 * of their own; the last 10 are kept. A problem in a line, or null (also when there is nothing to back up).
 */
export function backup(runs: ProductRunsHost, project: string, why: string, /** Told the backup's id once it is made. */ made?: (id: string, at: number) => void, protectId?: string): Promise<string | null> {
  return runs.guarded(project, () => backupNow(runs, project, why, made, protectId));
}

async function backupNow(runs: ProductRunsHost, project: string, why: string, made?: (id: string, at: number) => void, protectId?: string): Promise<string | null> {
  const { recipe } = runs.recipe(project);
  const home = runs.deps.backupsOf?.(project);
  if (!recipe || !home || !backsUp(runs, project)) {
    return null;
  }
  const disk = checkDiskSpace(home, MIN_BACKUP_FREE_BYTES, 'backup');
  if (!disk.ok) {
    runs.deps.log.warn('product.backup_low_disk', { freeBytes: disk.freeBytes, minBytes: disk.minBytes });
    return disk.message;
  }
  const at = Date.now();
  // (a folder of its own, always: two backups in the same millisecond, the one taken just before a restore and the
  // one being restored, shared a folder, and the restore brought back what it was meant to undo)
  const stamp = new Date(at).toISOString().replace(/[:.]/g, '-');
  fs.mkdirSync(home, { recursive: true });
  let id = stamp;
  for (let n = 2; ; n++) {
    try {
      fs.mkdirSync(path.join(home, id));
      break;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') {
        throw error;
      }
      id = `${stamp}-${n}`;
    }
  }
  const dir = path.join(home, id);
  fs.mkdirSync(path.join(dir, 'files'), { recursive: true });
  try {
    for (const entry of recipe.content ?? []) {
      const inside = relativeInside(project, entry);
      const from = inside && path.join(project, inside);
      if (inside && from && fs.existsSync(from)) {
        fs.mkdirSync(path.dirname(path.join(dir, 'files', inside)), { recursive: true });
        fs.cpSync(from, path.join(dir, 'files', inside), { recursive: true });
      }
    }
    if (recipe.backup) {
      const made = await runs.deps.commands.run({ cwd: project, command: recipe.backup, timeoutMs: RUN_MS, env: { RELAY_BACKUP_DIR: dir } });
      if (made.code !== 0) {
        throw new Error(lastLine(made.tail) || `its backup command ended with exit code ${made.code ?? 'none'}`);
      }
    }
  } catch (error) {
    fs.rmSync(dir, { recursive: true, force: true });
    runs.deps.log.warn('product.backup_failed', { message: error instanceof Error ? error.message : String(error) });
    return `Your data could not be backed up: ${error instanceof Error ? error.message : String(error)}`;
  }
  fs.writeFileSync(path.join(dir, 'backup.json'), JSON.stringify({ at, why, bytes: sizeOf(dir) }, null, 2));
  for (const old of backups(runs, project).slice(BACKUPS_KEPT)) {
    if (old.id === protectId) {
      continue;
    }
    fs.rmSync(path.join(home, old.id), { recursive: true, force: true });
  }
  runs.deps.log.info('product.backed_up', { id });
  runs.deps.core.emit({ table: 'product_runs', op: 'update', id: project });
  made?.(id, at);
  return null;
}

/** Whether the product is up, whoever started it: the one rule's answer (`standing`). */
export async function isRunning(runs: ProductRunsHost, project: string): Promise<boolean> {
  return (await runs.standing(project)).up;
}

/**
 * The owner's data backed up before a merge reaches the product, and the one place that says what a backup that
 * could not be taken means for the merge (the owner, 2026-11-30: a merge never waits for ever on a backup):
 *
 * - taken, or nothing to back up: null, and the merge goes on;
 * - not taken, and the product is not running: there is no live data to protect in that state. The merge goes on,
 *   with `note` for the slice's list;
 * - not taken with the product running: `hold`, and the merge is tried again; at the `BACKUP_TRIES`th go in a row
 *   (`tries` so far, counted by whoever merges) the merge goes on with a loud `note`. The owner is never asked.
 */
export async function backupBeforeMerge(runs: ProductRunsHost, project: string, title: string, tries = 0): Promise<{ hold: string } | { note: string } | { id: string; at: number } | null> {
  if (!backsUp(runs, project)) {
    return null;
  }
  let made: { id: string; at: number } | undefined;
  const unsafe = await backup(runs, project, `before "${title}" reaches the product`, (id, at) => (made = { id, at }));
  if (!unsafe) {
    // (the backup's id, for the slice's event list: what Revert offers back)
    return made ?? null;
  }
  if (!(await isRunning(runs, project))) {
    runs.deps.log.info('product.backup_skipped', { why: 'not_running' });
    return { note: 'no backup of your data was taken: the product was not running' };
  }
  // The service that holds the data is not running (the product counts as running while other services are up):
  // there is no live data to protect either, so it is merged at once, as for a product that is not running
  const down = serviceDown(unsafe, runs.recipe(project).recipe?.backup);
  if (down) {
    runs.deps.log.info('product.backup_skipped', { why: 'service_down' });
    return { note: `no backup of your data was taken: its database (${down}) was not running` };
  }
  if (tries + 1 >= BACKUP_TRIES) {
    runs.deps.log.warn('product.backup_given_up', { tries: tries + 1 });
    return { note: `NO BACKUP OF YOUR DATA WAS TAKEN BEFORE THIS MERGE. Relay tried ${tries + 1} times and each failed. ${unsafe}. Back it up from the Run page before you use what this slice changed` };
  }
  return { hold: `${unsafe}` };
}

/**
 * Puts the project's data back from a backup: a backup of the data as it is now is taken first (so this can be undone
 * too), the product is stopped, the files put back and the restore command run, and the product started again when
 * it was running. A problem in a line, or null.
 */
export function restore(runs: ProductRunsHost, project: string, id: string): Promise<string | null> {
  return runs.guarded(project, () => restoreNow(runs, project, id));
}

async function restoreNow(runs: ProductRunsHost, project: string, id: string): Promise<string | null> {
  const { recipe } = runs.recipe(project);
  const home = runs.deps.backupsOf?.(project);
  const dir = home && /^[\w-]+$/.test(id) ? path.join(home, id) : undefined;
  if (!recipe || !dir || !fs.existsSync(path.join(dir, 'backup.json'))) {
    return 'That backup is not there any more.';
  }
  const before = await backup(runs, project, 'Your data as it was before a restore', undefined, id);
  if (before) {
    return `${before} Nothing was restored.`;
  }
  const wasRunning = (await runs.seen(project)).run?.state === 'running';
  await runs.stop(project);
  for (const entry of recipe.content ?? []) {
    const inside = relativeInside(project, entry);
    const kept = inside && path.join(dir, 'files', inside);
    const to = inside && path.join(project, inside);
    if (!inside || !kept || !to || !fs.existsSync(kept) || !insideForReal(project, to)) {
      continue;
    }
    fs.rmSync(to, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(to), { recursive: true });
    fs.cpSync(kept, to, { recursive: true });
  }
  let problem: string | null = null;
  if (recipe.restore) {
    const put = await runs.deps.commands.run({ cwd: project, command: recipe.restore, timeoutMs: RUN_MS, env: { RELAY_BACKUP_DIR: dir } });
    problem = put.code === 0 ? null : `Its restore command did not finish: ${lastLine(put.tail) || `exit code ${put.code ?? 'none'}`}`;
  }
  if (wasRunning) {
    const started = await runs.start(project, MAIN_TARGET);
    problem ??= started.run?.state === 'failed' ? `The data is back, but the product did not start again: ${started.run.reason ?? 'no reason given'}` : null;
  }
  runs.deps.log.info('product.restored', { id, ok: !problem });
  return problem;
}

/** Copies the owner's content into the trial run's folder. True when there was content to copy and it was. */
export function copyContent(runs: ProductRunsHost, project: string, folder: string, content: string[]): boolean {
  let copied = false;
  for (const entry of content) {
    const inside = relativeInside(project, entry);
    const from = inside && path.join(project, inside);
    if (!inside || !from || !fs.existsSync(from)) {
      continue;
    }
    const to = path.join(folder, inside);
    // (never through a link: a folder of the copy linked to the project would make this the owner's own file,
    // and the line below would delete it. Where it really is must be inside the copy)
    if (!insideForReal(folder, to)) {
      runs.deps.log.warn('product.copy_linked', { entry: inside });
      continue;
    }
    try {
      fs.rmSync(to, { recursive: true, force: true });
      fs.mkdirSync(path.dirname(to), { recursive: true });
      fs.cpSync(from, to, { recursive: true });
      copied = true;
    } catch {
      runs.deps.log.warn('product.copy_failed', {});
    }
  }
  return copied;
}
