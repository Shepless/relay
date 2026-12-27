// `relay uninstall [--purge] [--yes]`: stops Relay, removes its service and app files, and keeps the data home and backups
// unless `--purge` is confirmed. Every read and write of the machine is injected so the teardown is provable without one.
import { join, resolve, sep } from 'node:path';
import { parseArgs } from 'node:util';
import type { InstallMode, Layout } from './runtime';

export interface UninstallDeps {
  readonly layout: Layout;
  readonly mode: InstallMode;
  readonly home: string;
  readonly platform: NodeJS.Platform;
  readonly out: (line: string) => void;
  serviceInstalled(): Promise<boolean>;
  removeService(): Promise<void>;
  /** The helper-machine service, which runs from the same app files. */
  workerInstalled(): Promise<boolean>;
  removeWorker(): Promise<void>;
  /** The worker's saved pairing, or null when this machine is not paired. */
  readonly workerPairing: string | null;
  readPid(): Promise<number | null>;
  kill(pid: number): void;
  alive(pid: number): boolean;
  sleep(ms: number): Promise<void>;
  /** Deletes a file or directory tree; a missing path is not an error. */
  remove(path: string): Promise<void>;
  /** Removes `path` only when it is an empty directory. */
  removeIfEmpty(path: string): Promise<void>;
  /** Whether the user can be asked; false when there is no terminal. */
  readonly interactive: boolean;
  confirm(question: string): Promise<boolean>;
}

export interface UninstallFlags {
  readonly purge: boolean;
  readonly yes: boolean;
}

/** Parses `relay uninstall`'s arguments; unknown options throw so a typo never runs a different teardown. */
export function uninstallFlagsOf(argv: readonly string[]): UninstallFlags {
  const { values } = parseArgs({ args: [...argv], options: { purge: { type: 'boolean' }, yes: { type: 'boolean', short: 'y' } } });
  return { purge: values.purge === true, yes: values.yes === true };
}

const STOP_POLLS = 20;
const STOP_POLL_MS = 250;

/** Whether deleting `path` would take the filesystem root or the user's home (or a parent of it) with it. */
function dangerousPath(path: string, home: string): boolean {
  const target = resolve(path);
  const root = resolve(sep);
  const base = resolve(home);
  return target === root || target === base || base.startsWith(target + sep);
}

/** Sends the stop signal; the pid may exit after the liveness probe (ESRCH) or be a reused pid of another user (EPERM). */
function signalStop(deps: UninstallDeps, pid: number): 'sent' | 'gone' | 'denied' {
  try {
    deps.kill(pid);
    return 'sent';
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (code === 'ESRCH') return 'gone';
    if (code === 'EPERM') return 'denied';
    throw error;
  }
}

/** Stops a running Relay; false (with the reason printed) when it is still alive, so nothing it uses may be deleted. */
async function stopRelay(deps: UninstallDeps): Promise<boolean> {
  const pid = await deps.readPid();
  if (pid === null || !deps.alive(pid)) return true;
  const signal = signalStop(deps, pid);
  if (signal === 'gone') return true;
  if (signal === 'denied') return deps.out(`Not allowed to stop pid ${pid} (another user's process, or not Relay); stop it yourself, then rerun \`relay uninstall\`.`), false;
  for (let poll = 0; poll < STOP_POLLS && deps.alive(pid); poll++) await deps.sleep(STOP_POLL_MS);
  if (deps.alive(pid)) return deps.out(`Relay (pid ${pid}) did not stop; stop it yourself, then rerun \`relay uninstall\`.`), false;
  deps.out(`Stopped Relay (pid ${pid}).`);
  return true;
}

/** Removes both services before the app files they run from. The pairing may sit in a folder the user chose, so it is only named. */
async function removeServices(deps: UninstallDeps): Promise<void> {
  if (await deps.serviceInstalled()) {
    await deps.removeService();
    deps.out('Relay service removed.');
  }
  if (await deps.workerInstalled()) {
    await deps.removeWorker();
    deps.out('Relay worker service removed.');
  }
  if (deps.workerPairing) deps.out(`Kept this machine's worker pairing in ${deps.workerPairing}; delete that file to forget it.`);
}

async function removeAppFiles(deps: UninstallDeps): Promise<void> {
  const { layout, home, platform } = deps;
  const entries = [layout.versionsDir, layout.toolsDir, layout.currentLink, `${layout.currentLink}.next`, join(layout.installDir, 'bin', 'relay'), layout.pidFile, layout.stateFile, layout.lockFile];
  for (const entry of entries) await deps.remove(entry);
  await deps.removeIfEmpty(join(layout.installDir, 'bin'));
  await deps.removeIfEmpty(layout.installDir);
  if (platform === 'darwin') await deps.remove(join(home, 'Library', 'Logs', 'Relay'));
}

/** Refuses a purge that is unsafe or unconfirmed; null when it may go ahead. */
async function purgeRefusal(deps: UninstallDeps, flags: UninstallFlags): Promise<string | null> {
  const { dataHome, backupsDir } = deps.layout;
  const unsafe = [dataHome, backupsDir].find((path) => dangerousPath(path, deps.home));
  if (unsafe) return `Refusing to purge ${unsafe}: it is the filesystem root or your home folder.`;
  if (flags.yes) return null;
  if (!deps.interactive) return 'Purging deletes your Relay data and backups; pass --yes to confirm.';
  return (await deps.confirm(`Delete ${dataHome} and ${backupsDir}? This cannot be undone.`)) ? null : 'Purge cancelled; nothing was removed.';
}

export async function uninstallRelay(deps: UninstallDeps, flags: UninstallFlags): Promise<number> {
  const { out, layout } = deps;
  if (deps.mode === 'docker') return out('Relay runs in Docker: stop it with `docker compose down` (add `-v` to delete its volumes).'), 1;
  if (dangerousPath(layout.installDir, deps.home)) return out(`Refusing to uninstall: ${layout.installDir} is the filesystem root or your home folder.`), 1;
  if (flags.purge) {
    const refusal = await purgeRefusal(deps, flags);
    if (refusal) return out(refusal), 1;
  }
  await removeServices(deps);
  // A Relay that is still running keeps using these files and its data home, so a failed stop leaves everything in place.
  if (!(await stopRelay(deps))) return 1;
  const homebrew = deps.mode === 'homebrew';
  if (homebrew) out('Relay files are managed by Homebrew: run `brew uninstall relay` to remove them.');
  // Backups live inside installDir, so they must go before an emptied installDir can be removed.
  if (flags.purge) await deps.remove(layout.backupsDir);
  if (!homebrew) {
    await removeAppFiles(deps);
    out(`Relay removed from ${layout.installDir}.`);
  }
  if (flags.purge) {
    await deps.remove(layout.dataHome);
    out(`Purged ${layout.dataHome} and ${layout.backupsDir}.`);
  } else {
    out(`Kept your data in ${layout.dataHome} and backups in ${layout.backupsDir}; rerun with --purge to delete them.`);
  }
  return 0;
}
