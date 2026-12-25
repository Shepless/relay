// What `relay-docker` does for a Docker install, done in this process for a native one: look up the newest GitHub
// Release, stage and hand it to the detached `_apply-update`, back Relay up, and prune Docker. It answers the same
// calls as `UpdaterClient`, so `global.server.act` and the host view need no second path.
import { existsSync } from 'node:fs';
import { backupRelay } from '../updater/backup';
import { must } from '../updater/commands';
import { latestRelease, spawnApply, stageRelease, updateLockHeld } from '../cli/self-update';
import { pidAlive, type InstallMode, type Layout } from '../cli/runtime';
import type { RunCommand as ExecRun } from '../cli/service';
import { dockerRunner } from '../previews/local-compose';
import { CodedError } from '../ws/project-served';
import type { UpdaterClient } from './server-ops';

const BACKUPS_KEPT = 10;
const PRUNE_MS = 300_000;
const STATUS_TTL_MS = 300_000;

export type HostUpdater = Pick<UpdaterClient, 'status' | 'backup' | 'dockerPrune' | 'apply' | 'invalidateStatusCache'> & {
  /** Throws why this install cannot update itself at all, before anything is asked of a release source. */
  readonly assertCanApply?: () => void;
};

export interface NativeSelfUpdaterDeps {
  readonly layout: Layout;
  readonly mode: InstallMode;
  readonly version: string;
  /** The `relay` CLI script and the Node that runs it: what `_apply-update` is started with. */
  readonly cliPath: string;
  readonly nodePath: string;
  /** The loopback port the update's health soak asks. */
  readonly port: () => number;
  readonly fetchFn: typeof fetch;
  readonly exec: ExecRun;
  readonly now: () => number;
  /** Runs Docker with the minimal environment; defaults to {@link dockerRunner}. */
  readonly docker?: ReturnType<typeof dockerRunner>;
  /** Whether the pid in `update.lock` still runs; defaults to a signal-0 probe. */
  readonly pidAlive?: (pid: number) => boolean;
}

type Status = Awaited<ReturnType<UpdaterClient['status']>>;

export class NativeSelfUpdater implements HostUpdater {
  private cached: { readonly at: number; readonly value: NonNullable<Status> } | null = null;
  /**
   * Set while this process stages a release and until the detached apply it started exits: a second apply would race on
   * the same staged folder. Once that apply holds `update.lock` the lock says so, across the server restart it causes.
   */
  private applying = false;
  /** Settles when the last backup asked for has ended. */
  private lastBackup: Promise<unknown> = Promise.resolve();

  constructor(private readonly deps: NativeSelfUpdaterDeps) {}

  /**
   * The newest release as the sidecar's status shape: the tag stands in for the digest, which a GitHub Release has none
   * of. Null when GitHub cannot be asked or holds no installable release; such an answer is never cached.
   */
  async status(_source?: unknown, { fresh = false }: { readonly fresh?: boolean } = {}): Promise<Status> {
    if (!fresh && this.cached && this.deps.now() - this.cached.at < STATUS_TTL_MS) return { ...this.cached.value, busy: await this.busy() };
    if (this.deps.mode === 'homebrew' || this.deps.mode === 'docker') return null;
    try {
      const found = await latestRelease(this.deps.fetchFn, this.deps.version);
      if (!found) return null;
      const value = { image: '', latestDigest: `v${found.release.version}`, latestVersion: found.release.version, updateAvailable: found.newer, busy: false };
      this.cached = { at: this.deps.now(), value };
      return { ...value, busy: await this.busy() };
    } catch {
      return null;
    }
  }

  private async busy(): Promise<boolean> {
    return this.applying || (await updateLockHeld(this.deps.layout.lockFile, this.deps.pidAlive ?? pidAlive));
  }

  invalidateStatusCache(): void {
    this.cached = null;
  }

  assertCanApply(): void {
    const { layout, mode } = this.deps;
    if (mode === 'homebrew') throw new CodedError('conflict', 'Relay was installed with Homebrew: run `brew upgrade relay`.');
    if (mode === 'docker') throw new CodedError('conflict', 'Relay runs in Docker: update it through relay-docker.');
    if (!existsSync(layout.currentLink)) throw new CodedError('failed', `Relay is not installed under ${layout.installDir}; reinstall with install.sh to enable updates.`);
  }

  /** Stages the newest release and starts its detached apply; this server is restarted by it shortly after. */
  async apply(): Promise<void> {
    this.assertCanApply();
    if (this.applying) throw new CodedError('conflict', 'An update is already in progress.');
    this.applying = true; // before any await, so two concurrent calls cannot both pass
    try {
      if (await updateLockHeld(this.deps.layout.lockFile, this.deps.pidAlive ?? pidAlive)) throw new CodedError('conflict', 'An update is already in progress.');
      const found = await latestRelease(this.deps.fetchFn, this.deps.version);
      if (!found) throw new CodedError('failed', 'No installable Relay release was found.');
      const { release } = found;
      // the latest release can change after the caller's check (a pulled or re-tagged release): never go back
      if (!found.newer) {
        const why = release.version === this.deps.version ? 'is already running' : `is not newer than the running v${this.deps.version}`;
        throw new CodedError('conflict', `Relay v${release.version} ${why}.`);
      }
      await stageRelease({ fetchFn: this.deps.fetchFn, run: this.deps.exec, layout: this.deps.layout }, release);
      await spawnApply(this.deps.nodePath, this.deps.cliPath, { from: this.deps.version, to: release.version, port: this.deps.port(), mode: this.deps.mode }, () => {
        this.applying = false;
      });
    } catch (error) {
      this.applying = false;
      throw error;
    }
  }

  /**
   * One backup at a time: each ends by removing every partial folder in the backup dir as a crash's leftover, which
   * would take another backup's folder from under it mid-copy.
   */
  backup(): Promise<void> {
    const done = this.lastBackup.then(async () => {
      const { dataHome, backupsDir, globalDbName } = this.deps.layout;
      await backupRelay(dataHome, backupsDir, BACKUPS_KEPT, undefined, globalDbName);
    });
    this.lastBackup = done.catch(() => undefined);
    return done;
  }

  async dockerPrune(): Promise<void> {
    try {
      await must(this.deps.docker ?? dockerRunner(), 'docker', ['system', 'prune', '-f'], PRUNE_MS);
    } catch {
      throw new CodedError('failed', 'Docker is not installed or running on this machine.');
    }
  }
}
