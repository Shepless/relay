// Updating and restarting the Relay container: pull, stop, cold backup, start, dual health soak, and on failure an
// automatic rollback to the previous image (then to the backed-up databases). Only `node:*` modules may be imported here.
import { dirname } from 'node:path';
import { backupRelay, checkBackupDir, drillBackup, restoreDatabases, type BackupResult } from './backup';
import { must, type RunCommand } from './commands';
import { COMPOSE_VARS, type UpdaterConfig } from './config';
import { soakHealthy, type Clock } from './health';
import { redactSecret, withDockerConfig, type RegistryAuth } from './registry';

export interface UpdaterDeps {
  readonly config: UpdaterConfig;
  readonly run: RunCommand;
  readonly clock: Clock;
  /** One look at Relay's health. */
  readonly healthy: () => Promise<boolean>;
  /** Asks the registry (with `auth` when given) for the tag's current digest, or null when it cannot say. */
  readonly latestDigest: (auth?: RegistryAuth) => Promise<string | null>;
  /** The `RELAY_VERSION` baked into the image behind a registry digest, or null when it cannot say. */
  readonly latestVersion: (digest: string, auth?: RegistryAuth) => Promise<string | null>;
}

/** How the last update or restart ended. */
export interface Outcome {
  readonly ok: boolean;
  readonly rolledBack: boolean;
  /** Whether the container was healthy once the rollback finished. */
  readonly rolledBackHealthy?: boolean;
  readonly message: string;
  readonly at: number;
}

/** How the last scheduled drill ended: the backup it restored and checked, and every problem found. */
export interface DrillOutcome {
  readonly ok: boolean;
  readonly backup: string | null;
  readonly databases: number;
  readonly problems: readonly string[];
  readonly at: number;
}

/** What a started job answers at once: accepted, or refused because another is running. */
export interface Started {
  readonly status: 202 | 409;
  readonly message: string;
}

const PULL_MS = 180_000;
const UP_MS = 60_000;
const STOP_MS = 35_000;
const INSPECT_MS = 10_000;

const describe = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** The one job runner: at most one update, restart or backup at a time, and the outcome of the last. */
export class Updater {
  private busy = false;
  private last: Outcome | null = null;
  private lastDrill: DrillOutcome | null = null;
  private running: Promise<Outcome> | null = null;
  // a digest names immutable content, so its version is asked once and kept (bounded: only the newest digest is kept)
  private versionOf: { readonly digest: string; readonly version: string } | null = null;

  constructor(private readonly deps: UpdaterDeps) {}

  /** What runs, what the registry offers and how the last jobs ended; `auth` reaches a private registry. */
  async status(auth?: RegistryAuth): Promise<Record<string, unknown>> {
    const { config } = this.deps;
    const [running, latest] = await Promise.all([this.runningDigest(), this.deps.latestDigest(auth)]);
    const version = latest === null ? null : await this.versionFor(latest, auth);
    return {
      ok: true,
      image: `${config.registry}/${config.image}:${config.tag}`,
      runningDigest: running,
      latestDigest: latest,
      latestVersion: version,
      updateAvailable: latest !== null && latest !== running,
      busy: this.busy,
      lastResult: this.last,
      lastDrill: this.lastDrill,
    };
  }

  /** The `RELAY_VERSION` behind `digest`, asked once per digest; an unanswered registry is asked again next look. */
  private async versionFor(digest: string, auth: RegistryAuth | undefined): Promise<string | null> {
    if (this.versionOf?.digest === digest) return this.versionOf.version;
    const version = await this.deps.latestVersion(digest, auth);
    if (version !== null) this.versionOf = { digest, version };
    return version;
  }

  /**
   * Starts an update in the background: the caller is the container about to be replaced, so it is answered first.
   * `auth` is used for the pull only and never kept.
   */
  startApply(auth?: RegistryAuth): Started {
    return this.start(() => this.apply(auth), 'Update started. Relay restarts shortly.');
  }

  startRestart(): Started {
    return this.start(() => this.restart(), 'Restart started. Reconnecting shortly.');
  }

  /** At start-up: a Relay container left stopped (a sidecar stopped mid-update) is started again. */
  startRecovery(): Started {
    return this.start(() => this.recover(), 'Checking that Relay is running.');
  }

  /** The scheduled drill: a fresh backup, restored into scratch and checked. */
  async drill(): Promise<DrillOutcome | null> {
    if (this.busy) return null;
    this.busy = true;
    try {
      const backup = await this.backup();
      const { databases, faults } = await drillBackup(backup.path);
      const problems = faults.map((fault) => `${fault.db}: ${fault.problem}`);
      this.lastDrill = { ok: problems.length === 0, backup: backup.path, databases, problems, at: this.deps.clock.now() };
    } catch (error) {
      this.lastDrill = { ok: false, backup: null, databases: 0, problems: [describe(error)], at: this.deps.clock.now() };
    } finally {
      this.busy = false;
    }
    return this.lastDrill;
  }

  /** The job in progress, for tests and shutdown. */
  settled(): Promise<Outcome> | null {
    return this.running;
  }

  /** A backup taken now, with Relay still running: each database is snapshotted in one read transaction. */
  async backupNow(): Promise<BackupResult | null> {
    if (this.busy) return null;
    this.busy = true;
    try {
      return await this.backup();
    } finally {
      this.busy = false;
    }
  }

  private backup(): Promise<BackupResult> {
    const { relayHome, backupDir, backupKeep } = this.deps.config;
    return backupRelay(relayHome, backupDir, backupKeep, new Date(this.deps.clock.now()));
  }

  private async apply(auth: RegistryAuth | undefined): Promise<Outcome> {
    const previous = await this.runningImage();
    try {
      // pulled while Relay still runs, so a slow or failed download costs no downtime
      await withDockerConfig(this.deps.config.registry, auth, (extraEnv) => this.compose(['pull', this.service], PULL_MS, extraEnv));
    } catch (error) {
      return this.finish({ ok: false, rolledBack: false, message: redactSecret(describe(error), auth) });
    }
    try {
      // an unwritable backup folder refuses the update before Relay is stopped, so it costs no downtime
      await checkBackupDir(this.deps.config.backupDir);
    } catch (error) {
      return this.finish({ ok: false, rolledBack: false, message: `Backup folder not writable: ${describe(error)}` });
    }
    let backup: string | null = null;
    try {
      // stopped before the backup, so every database is quiet and the backup is one coherent moment
      await this.compose(['stop', this.service], STOP_MS);
      backup = (await this.backup()).path;
      await this.compose(['up', '-d', '--no-deps', this.service], UP_MS);
      if (await this.soak()) {
        const self = await this.recreateSelf();
        return this.finish({ ok: true, rolledBack: false, message: `Updated and healthy.${self}` });
      }
      return this.rollback(previous, backup, 'The new image failed its health soak');
    } catch (error) {
      return this.rollback(previous, backup, describe(error));
    }
  }

  private async restart(): Promise<Outcome> {
    try {
      await this.compose(['stop', this.service], STOP_MS);
      await this.compose(['up', '-d', '--no-deps', '--pull', 'never', this.service], UP_MS);
      const ok = await this.soak();
      return this.finish({ ok, rolledBack: false, message: ok ? 'Restarted and healthy.' : 'Restarted but failed its health soak.' });
    } catch (error) {
      return this.finish({ ok: false, rolledBack: false, message: describe(error) });
    }
  }

  private async recover(): Promise<Outcome> {
    const { code, output } = await this.deps.run('docker', ['inspect', '--type', 'container', '--format', '{{.State.Running}}', this.service], INSPECT_MS);
    // nothing to report when Relay is running, or when there is no Relay container at all
    if (code !== 0 || output.trim() !== 'false') return { ok: true, rolledBack: false, message: 'Relay was not found stopped.', at: this.deps.clock.now() };
    try {
      await this.compose(['up', '-d', '--no-deps', '--pull', 'never', this.service], UP_MS);
      const ok = await this.soak();
      return this.finish({ ok, rolledBack: false, message: `Relay was found stopped at start-up and started again${ok ? '' : ', but failed its health soak'}.` });
    } catch (error) {
      return this.finish({ ok: false, rolledBack: false, message: `Relay was found stopped at start-up and could not be started: ${describe(error)}` });
    }
  }

  /**
   * Once Relay is healthy on a new image, this sidecar is recreated on it too, so a fix to the updater ships through the
   * updater. A detached one-shot container does it, since Compose stops the container it replaces. Answers a note for
   * the outcome; a failure here never fails the update.
   */
  private async recreateSelf(): Promise<string> {
    const { selfService, composeFile } = this.deps.config;
    try {
      const [mine, target] = await Promise.all([this.containerImage(selfService), this.containerImage(this.service)]);
      if (mine === null || target === null || mine === target) return '';
      const dir = dirname(composeFile);
      const env = COMPOSE_VARS.flatMap((name) => ['-e', name]);
      const mounts = ['/var/run/docker.sock', dir, this.deps.config.envFile].flatMap((path) => ['-v', `${path}:${path}:ro`]);
      const args = ['run', '--rm', '-d', '--user', '0', '--name', `${selfService}-recreate-${this.deps.clock.now()}`, ...env, ...mounts];
      await must(this.deps.run, 'docker', [...args, '--entrypoint', 'docker', target, 'compose', '-f', composeFile, 'up', '-d', '--no-deps', '--pull', 'never', selfService], INSPECT_MS);
      return ` ${selfService} is being recreated on the new image.`;
    } catch (error) {
      return ` ${selfService} could not be recreated on the new image: ${describe(error)}`;
    }
  }

  private start(job: () => Promise<Outcome>, message: string): Started {
    if (this.busy) return { status: 409, message: 'An update, restart or backup is already running.' };
    this.busy = true;
    this.running = job().finally(() => {
      this.busy = false;
      this.running = null;
    });
    return { status: 202, message };
  }

  /**
   * Puts the previous image back under the tag and starts it; if it is still not healthy, the databases are restored
   * from this update's backup (a failed release may have migrated them) and it is started once more.
   */
  private async rollback(previous: string | null, backup: string | null, reason: string): Promise<Outcome> {
    if (previous === null) return this.finish({ ok: false, rolledBack: false, message: `${reason}; no previous image to roll back to.` });
    try {
      const { registry, image, tag, relayHome } = this.deps.config;
      await must(this.deps.run, 'docker', ['tag', previous, `${registry}/${image}:${tag}`], INSPECT_MS);
      await this.compose(['up', '-d', '--no-deps', '--pull', 'never', this.service], UP_MS);
      let healthy = await this.soak();
      if (!healthy && backup !== null) {
        await this.compose(['stop', this.service], STOP_MS);
        await restoreDatabases(backup, relayHome);
        await this.compose(['up', '-d', '--no-deps', '--pull', 'never', this.service], UP_MS);
        healthy = await this.soak();
      }
      const after = healthy ? 'rolled back to the previous image.' : 'rolled back, but the previous image is not healthy either.';
      return this.finish({ ok: false, rolledBack: true, rolledBackHealthy: healthy, message: `${reason}; ${after}` });
    } catch (error) {
      return this.finish({ ok: false, rolledBack: false, message: `${reason}; rollback failed: ${describe(error)}` });
    }
  }

  private finish(outcome: Omit<Outcome, 'at'>): Outcome {
    this.last = { ...outcome, at: this.deps.clock.now() };
    return this.last;
  }

  private get service(): string {
    return this.deps.config.service;
  }

  private soak(): Promise<boolean> {
    return soakHealthy(this.deps.healthy, this.deps.config.soak, this.deps.clock);
  }

  private compose(args: readonly string[], timeoutMs: number, extraEnv?: Readonly<Record<string, string>>): Promise<string> {
    return must(this.deps.run, 'docker', ['compose', '-f', this.deps.config.composeFile, ...args], timeoutMs, extraEnv);
  }

  /** The image id the Relay container runs, or null when there is no such container. */
  private runningImage(): Promise<string | null> {
    return this.containerImage(this.service);
  }

  private async containerImage(container: string): Promise<string | null> {
    const { code, output } = await this.deps.run('docker', ['inspect', '--type', 'container', '--format', '{{.Image}}', container], INSPECT_MS);
    return code === 0 && output.trim() !== '' ? output.trim() : null;
  }

  /** The registry digest of the image the Relay container runs, or null for a locally built one. */
  private async runningDigest(): Promise<string | null> {
    const id = await this.runningImage();
    if (id === null) return null;
    const { code, output } = await this.deps.run('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', id], INSPECT_MS);
    if (code !== 0) return null;
    const digests = JSON.parse(output || '[]') as unknown;
    const mine = Array.isArray(digests) ? digests.find((d): d is string => typeof d === 'string' && d.includes(`/${this.deps.config.image}@`)) : undefined;
    return mine?.split('@')[1] ?? null;
  }
}
