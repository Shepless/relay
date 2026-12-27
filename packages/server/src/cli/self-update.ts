// Relay's native self-updater. `stageRelease` downloads a GitHub Release and proves its SHA-256 before a byte is
// extracted; `applyUpdate` (run detached as `relay _apply-update`, so it outlives the server it restarts) stops Relay, backs
// up its cold databases, swaps the `current` symlink atomically, starts, soaks `/api/health`, and rolls symlink and databases back on failure.
import { compareSemver, isNewerVersion, parseSemver } from '@relay-v3/contract';
import { spawn } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import { createWriteStream } from 'node:fs';
import { mkdir, readdir, readFile, readlink, rename, rm, symlink, writeFile } from 'node:fs/promises';
import { basename, join } from 'node:path';
import { Readable, Transform } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import type { ReadableStream as WebReadableStream } from 'node:stream/web';
import { checkBackupDir, type BackupResult } from '../updater/backup';
import type { SoakConfig } from '../updater/config';
import { soakHealthy, type Clock } from '../updater/health';
import { isInstallMode, parsePort, type HealthSample, type InstallMode, type Layout } from './runtime';
import { startService, stopService, type RunCommand, type ServiceContext } from './service';

const RELEASES_REPO = 'Shepless/relay';
const KEEP_VERSIONS = 3;
const BACKUPS_KEPT = 10;
const DOWNLOAD_TIMEOUT_MS = 300_000;
const MAX_TARBALL_BYTES = 512 * 1024 * 1024;
const MAX_SUMS_BYTES = 1024 * 1024;
/** Longer than the supervisor's 30s engine drain grace, so a server still draining is not given up on. */
const STOP_WAIT_MS = 35_000;
/** How long an empty lock may be one whose creator has not written its pid yet. */
const EMPTY_LOCK_GRACE_MS = 2_000;
const EMPTY_LOCK_POLL_MS = 200;
const SOAK: SoakConfig = { timeoutMs: 30_000, soakMs: 2_000, pollMs: 1_000, needed: 2 };

export interface ReleaseInfo {
  readonly version: string;
  readonly tarballUrl: string;
  readonly sumsUrl: string;
}

interface LatestRelease {
  readonly release: ReleaseInfo;
  readonly newer: boolean;
}

interface GithubRelease {
  readonly tag_name?: unknown;
  readonly assets?: readonly { readonly name?: unknown; readonly url?: unknown; readonly browser_download_url?: unknown }[];
}

/** The optional GitHub token for private release repos; unset keeps the unauthenticated public flow. */
const githubToken = (): string | undefined => process.env.RELAY_GITHUB_TOKEN || process.env.GITHUB_TOKEN || undefined;

/** Whether `url` answers (a redirect to the asset CDN counts); unauthenticated downloads are not API-rate-limited. */
async function assetExists(fetchFn: typeof fetch, url: string): Promise<boolean> {
  const answer = await fetchFn(url, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  return answer.status < 400;
}

/**
 * The public `latest` release via github.com's `/releases/latest` redirect, which unlike api.github.com is not rate limited
 * per IP (a shared office NAT exhausts the 60/hour API quota). Undefined when the redirect does not name a release tag, so
 * the caller falls back to the API; null when that release lacks its tarball or checksum file.
 */
async function latestViaRedirect(fetchFn: typeof fetch, repo: string): Promise<ReleaseInfo | null | undefined> {
  const answer = await fetchFn(`https://github.com/${repo}/releases/latest`, { method: 'HEAD', redirect: 'manual', signal: AbortSignal.timeout(10_000) });
  const found = /\/releases\/tag\/v?([^/?#]+)$/.exec(answer.headers.get('location') ?? '')?.[1];
  if (!found || !parseSemver(found)) return undefined;
  const base = `https://github.com/${repo}/releases/download/v${found}`;
  const tarballUrl = `${base}/relay-v${found}.tar.gz`;
  const sumsUrl = `${base}/SHA256SUMS.txt`;
  const present = await Promise.all([assetExists(fetchFn, tarballUrl), assetExists(fetchFn, sumsUrl)]);
  return present.every(Boolean) ? { version: found, tarballUrl, sumsUrl } : null;
}

async function releaseViaApi(fetchFn: typeof fetch, which: string, repo: string, token: string | undefined): Promise<ReleaseInfo | null> {
  const answer = await fetchFn(`https://api.github.com/repos/${repo}/releases/${which}`, {
    headers: { accept: 'application/vnd.github+json', ...(token ? { authorization: `Bearer ${token}` } : {}) },
    signal: AbortSignal.timeout(10_000),
  });
  if (!answer.ok) throw new Error(`GitHub Releases answered ${answer.status}`);
  const body = (await answer.json()) as GithubRelease;
  const tag = typeof body.tag_name === 'string' ? body.tag_name : '';
  if (!parseSemver(tag)) return null;
  const found = tag.replace(/^v/, '');
  const urlOf = (name: string): string | null => {
    const asset = body.assets?.find((candidate) => candidate.name === name);
    // a private repo's browser_download_url needs a web session; the asset API URL accepts the token
    const url = token ? asset?.url : asset?.browser_download_url;
    return typeof url === 'string' ? url : null;
  };
  const tarballUrl = urlOf(`relay-v${found}.tar.gz`);
  const sumsUrl = urlOf('SHA256SUMS.txt');
  return tarballUrl && sumsUrl ? { version: found, tarballUrl, sumsUrl } : null;
}

/** The newest GitHub Release (or `version`'s) and whether it beats `running`; null when it has no tarball and checksum file for its tag. */
export async function latestRelease(fetchFn: typeof fetch, running: string, version?: string, repo: string = RELEASES_REPO, token: string | undefined = githubToken()): Promise<LatestRelease | null> {
  // a token means a private repo (the redirect would need a web session) and a pinned version has no redirect: both use the API
  const viaRedirect = version || token ? undefined : await latestViaRedirect(fetchFn, repo).catch(() => undefined);
  const release = viaRedirect === undefined ? await releaseViaApi(fetchFn, version ? `tags/v${version.replace(/^v/, '')}` : 'latest', repo, token) : viaRedirect;
  return release ? { release, newer: isNewerVersion(release.version, running, false) } : null;
}

/** The hex digest `SHA256SUMS.txt` lists for `file` (`<hex>  <file>` lines, `*` marking binary mode). */
function checksumFor(sums: string, file: string): string | null {
  for (const line of sums.split('\n')) {
    const match = /^([0-9a-f]{64})\s+\*?(.+?)\s*$/i.exec(line);
    if (match && match[2] === file) return (match[1] ?? '').toLowerCase();
  }
  return null;
}

interface StageDeps {
  readonly fetchFn: typeof fetch;
  readonly run: RunCommand;
  readonly layout: Layout;
  /** Cap on the tarball; an answer that outgrows it is cut off. Defaults to {@link MAX_TARBALL_BYTES}. */
  readonly maxTarballBytes?: number;
  /** GitHub token for private release assets. Defaults to `RELAY_GITHUB_TOKEN` / `GITHUB_TOKEN`. */
  readonly token?: string;
}

/** Streams `url` into `file`, hashing as it goes, and aborts the moment more than `maxBytes` arrive; returns the SHA-256 hex. */
async function download(fetchFn: typeof fetch, url: string, file: string, maxBytes: number, token?: string): Promise<string> {
  const headers = token ? { authorization: `Bearer ${token}`, accept: 'application/octet-stream' } : undefined;
  const answer = await fetchFn(url, { ...(headers ? { headers } : {}), signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
  if (!answer.ok) throw new Error(`Downloading ${url} answered ${answer.status}`);
  if (!answer.body) throw new Error(`Downloading ${url} answered without a body`);
  const tooBig = () => new Error(`Downloading ${url} exceeded the ${maxBytes}-byte limit`);
  if (Number(answer.headers.get('content-length')) > maxBytes) throw tooBig();
  const hash = createHash('sha256');
  let received = 0;
  const counted = new Transform({
    transform(chunk: Buffer, _encoding, done) {
      received += chunk.length;
      if (received > maxBytes) return done(tooBig());
      hash.update(chunk);
      done(null, chunk);
    },
  });
  await pipeline(Readable.fromWeb(answer.body as WebReadableStream), counted, createWriteStream(file));
  return hash.digest('hex');
}

/** Everything a release needs to boot and serve its UI: `REQUIRED_RELEASE_FILES` in `scripts/pack-release.mjs`. */
const RELEASE_FILES = ['dist/relay-cli.mjs', 'dist/relay-server.mjs', 'dist/relay-engine.mjs', 'dist/relay-mcp.mjs', 'dist/web/index.html'];

/** The first release with the remote worker's program; an older one is complete without it. */
const FIRST_WORKER_RELEASE = [3, 92, 0] as const;

const releaseFiles = (version: string): readonly string[] => {
  const parsed = parseSemver(version);
  return parsed && compareSemver(parsed, FIRST_WORKER_RELEASE) >= 0 ? [...RELEASE_FILES, 'dist/relay-worker.mjs'] : RELEASE_FILES;
};

const exists = (path: string): Promise<boolean> => readFile(path).then(() => true, () => false);

/** Downloads, verifies the SHA-256, extracts and renames into `versions/<ver>`; any failure leaves no staging folder behind. */
export async function stageRelease(deps: StageDeps, release: ReleaseInfo): Promise<string> {
  const { layout } = deps;
  const token = deps.token ?? githubToken();
  const final = join(layout.versionsDir, release.version);
  // replacing the version directory the server is executing from would pull its files out from under it
  if (basename(await readlink(layout.currentLink).catch(() => '')) === release.version) throw new Error(`Relay v${release.version} is the running version and cannot be staged again`);
  const staging = join(layout.versionsDir, `.staging-${release.version}-${randomBytes(4).toString('hex')}`);
  await mkdir(staging, { recursive: true });
  try {
    const archive = join(staging, 'release.tar.gz');
    const sumsFile = join(staging, 'SHA256SUMS.txt');
    const [actual] = await Promise.all([
      download(deps.fetchFn, release.tarballUrl, archive, deps.maxTarballBytes ?? MAX_TARBALL_BYTES, token),
      download(deps.fetchFn, release.sumsUrl, sumsFile, MAX_SUMS_BYTES, token),
    ]);
    const expected = checksumFor(await readFile(sumsFile, 'utf8'), `relay-v${release.version}.tar.gz`);
    if (!expected) throw new Error(`SHA256SUMS.txt has no entry for relay-v${release.version}.tar.gz`);
    if (actual !== expected) throw new Error(`SHA-256 mismatch for relay-v${release.version}.tar.gz: expected ${expected}, got ${actual}`);
    const unpacked = join(staging, 'unpacked');
    await mkdir(unpacked);
    const tar = await deps.run('tar', ['-xzf', archive, '-C', unpacked]);
    if (tar.code !== 0) throw new Error(`tar failed with exit code ${tar.code}`);
    for (const file of releaseFiles(release.version)) {
      if (!(await exists(join(unpacked, file)))) throw new Error(`The release is missing ${file}`);
    }
    await rm(final, { recursive: true, force: true });
    await rename(unpacked, final);
    return final;
  } finally {
    await rm(staging, { recursive: true, force: true });
  }
}

/** What `_apply-update` needs, passed on its command line by the process that staged the release. */
interface ApplyPlan {
  readonly from: string;
  readonly to: string;
  readonly port: number;
  readonly mode: InstallMode;
}

export const applyArgs = (plan: ApplyPlan): string[] => ['_apply-update', plan.from, plan.to, String(plan.port), plan.mode];

export function parseApplyArgs(args: readonly string[]): ApplyPlan {
  const [from, to, portText, mode] = args;
  const port = parsePort(portText);
  if (!from || !to || port === null || !isInstallMode(mode)) throw new Error('usage: relay _apply-update <from> <to> <port 1-65535> <install mode>');
  return { from, to, port, mode };
}

/**
 * Starts `_apply-update` from the running (old) CLI, detached so restarting the server cannot take it down. Resolves once
 * it has started and rejects when it cannot start; `onExit` runs if it later exits, so a caller never waits on a helper
 * that is gone.
 */
export function spawnApply(nodePath: string, cli: string, plan: ApplyPlan, onExit?: () => void, launch: typeof spawn = spawn): Promise<void> {
  return new Promise((started, failed) => {
    const child = launch(nodePath, [cli, ...applyArgs(plan)], { detached: true, stdio: 'ignore' });
    child.once('error', failed);
    child.once('spawn', () => started());
    child.once('exit', () => onExit?.());
    child.unref();
  });
}

type UpdateStatus = 'succeeded' | 'rolled_back' | 'failed';

/** Stops and starts the running Relay; `stop` returns only once the old process has exited and released its databases. */
interface ServerControl {
  stop(): Promise<void>;
  start(): Promise<void>;
}

export interface ApplyDeps {
  readonly layout: Layout;
  readonly clock: Clock;
  readonly health: (port: number) => Promise<HealthSample | null>;
  readonly backup: (home: string, backupDir: string, keep: number) => Promise<BackupResult>;
  readonly restore: (backup: string, home: string) => Promise<number>;
  readonly server: ServerControl;
  readonly pidAlive: (pid: number) => boolean;
}

/** The pid recorded in the lock `file`; 0 when it is missing, unreadable, empty or not a pid. */
async function lockHolder(file: string): Promise<number> {
  const holder = Number(await readFile(file, 'utf8').catch(() => '0'));
  return holder > 0 ? holder : 0;
}

/** Whether a live process holds the update lock `file`; a lock left by a dead one does not count. */
export async function updateLockHeld(file: string, pidAlive: (pid: number) => boolean): Promise<boolean> {
  const holder = await lockHolder(file);
  return holder > 0 && pidAlive(holder);
}

async function acquireLock(file: string, deps: ApplyDeps): Promise<void> {
  let graceEnds: number | null = null;
  let tookOver = false;
  for (;;) {
    try {
      await writeFile(file, String(process.pid), { flag: 'wx' });
      return;
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
    }
    const holder = await lockHolder(file);
    if (!holder) {
      graceEnds ??= deps.clock.now() + EMPTY_LOCK_GRACE_MS;
      if (deps.clock.now() < graceEnds) {
        await deps.clock.sleep(EMPTY_LOCK_POLL_MS);
        continue;
      }
    }
    if (tookOver || (holder && deps.pidAlive(holder))) throw new Error('Another Relay update is already running');
    tookOver = true;
    await rm(file, { force: true }); // its owner is gone: a stale lock
  }
}

/** Points `current` at `target` in one rename, so a reader sees the old or the new version, never neither. */
async function swapCurrent(layout: Layout, target: string): Promise<void> {
  const staged = `${layout.currentLink}.next`;
  await rm(staged, { force: true });
  await symlink(target, staged);
  await rename(staged, layout.currentLink);
}

/** Removes all but the newest {@link KEEP_VERSIONS} versions, and never the `keep` ones (current and previous). */
async function pruneVersions(versionsDir: string, keep: readonly string[]): Promise<void> {
  const rank = (name: string) => parseSemver(name) ?? [0, 0, 0] as const;
  const names = (await readdir(versionsDir)).filter((name) => parseSemver(name) !== null);
  const kept = new Set([...names.sort((a, b) => compareSemver(rank(b), rank(a))).slice(0, KEEP_VERSIONS), ...keep]);
  for (const name of names) if (!kept.has(name)) await rm(join(versionsDir, name), { recursive: true, force: true });
}

const errorText = (error: unknown): string => (error instanceof Error ? error.message : String(error));

/** Runs `bringBack` to get Relay running again after `failure`, and answers what to record: the failure, and why Relay is still down if it is. */
async function recovered(failure: string, bringBack: () => Promise<void>): Promise<string> {
  try {
    await bringBack();
    return failure;
  } catch (error) {
    return `${failure}; restarting Relay failed: ${errorText(error)}`;
  }
}

/** The server is stopped before its databases are restored: overwriting a live WAL database would corrupt it. */
async function rollback(deps: ApplyDeps, plan: ApplyPlan, prevTarget: string, backup: string): Promise<void> {
  await deps.server.stop();
  await swapCurrent(deps.layout, prevTarget);
  await deps.restore(backup, deps.layout.dataHome);
  await deps.server.start();
  // the previous version answering is what shows the rollback to the UI; one that never does is a failed update, not a rolled-back one
  if (!(await soakHealthy(async () => (await deps.health(plan.port))?.ok === true, SOAK, deps.clock))) {
    throw new Error(`Relay v${plan.from} did not pass the health soak after the rollback`);
  }
}

/**
 * Runs one update under the exclusive lock. The pre-update backup, taken with Relay stopped so no write lands between it
 * and the swap, is the rollback's source; a stop or backup that fails starts Relay again, and a failure at any step after the
 * swap (start, soak, a throw) puts `current`, the databases and the process back on the previous version.
 */
export async function applyUpdate(deps: ApplyDeps, plan: ApplyPlan): Promise<UpdateStatus> {
  const { layout } = deps;
  await mkdir(layout.installDir, { recursive: true });
  await acquireLock(layout.lockFile, deps);
  const finish = async (status: UpdateStatus, error?: string): Promise<UpdateStatus> => {
    await writeFile(layout.stateFile, JSON.stringify({ status, from: plan.from, to: plan.to, at: deps.clock.now(), ...(error ? { error } : {}) }));
    return status;
  };
  try {
    const prevTarget = await readlink(layout.currentLink);
    const before = await deps.health(plan.port);
    try {
      await checkBackupDir(layout.backupsDir); // refused before the stop, so it costs no downtime
    } catch (error) {
      return await finish('failed', `Backup failed, nothing was changed: ${errorText(error)}`);
    }
    try {
      await deps.server.stop();
    } catch (error) {
      // already told to stop, it may exit at any moment with nothing left to revive it: wait for that once more, then start
      // it again. One that never exits is left alone, since a second server beside it would share its databases.
      return await finish('failed', await recovered(`Relay did not stop in time, the update was not applied: ${errorText(error)}`, async () => {
        await deps.server.stop();
        await deps.server.start();
      }));
    }
    let backupPath: string;
    try {
      backupPath = (await deps.backup(layout.dataHome, layout.backupsDir, BACKUPS_KEPT)).path;
    } catch (error) {
      return await finish('failed', await recovered(`Backup failed, nothing was changed: ${errorText(error)}`, () => deps.server.start()));
    }
    try {
      await swapCurrent(layout, join(layout.versionsDir, plan.to));
      await deps.server.start();
      const healthy = await soakHealthy(async () => {
        const seen = await deps.health(plan.port);
        return seen?.ok === true && seen.version === plan.to && seen.bootId !== before?.bootId;
      }, SOAK, deps.clock);
      if (!healthy) throw new Error(`Relay v${plan.to} did not pass the health soak`);
    } catch (error) {
      try {
        await rollback(deps, plan, prevTarget, backupPath);
      } catch (rollbackError) {
        return await finish('failed', `${errorText(error)}; rollback failed: ${errorText(rollbackError)}`);
      }
      return await finish('rolled_back', errorText(error));
    }
    await pruneVersions(layout.versionsDir, [plan.to, basename(prevTarget)]);
    return await finish('succeeded');
  } finally {
    await rm(layout.lockFile, { force: true });
  }
}

/** What it takes to stop and start a Relay that no service manager owns. */
export interface DirectOps {
  readonly readPid: () => Promise<number | null>;
  readonly kill: (pid: number) => void;
  readonly alive: (pid: number) => boolean;
  readonly spawnServer: () => number | null;
  readonly writePid: (pid: number) => Promise<void>;
  /** Clears the pid file when it still records `pid`; the server's own `serve` wrapper may already have. */
  readonly releasePid: (pid: number) => Promise<void>;
}

/**
 * Controls Relay for `mode`: the user service when there is one, else SIGTERM the recorded pid and start `relay-server.mjs`
 * detached. Either way `stop` returns only once the recorded server process is gone and its pid file released, because the
 * databases are restored next and overwriting a WAL database a live process holds open would corrupt it.
 */
export function serverControlFor(mode: InstallMode, service: ServiceContext, direct: DirectOps, clock: Clock): ServerControl {
  const supervised = mode === 'native-systemd' || mode === 'native-launchd';
  return {
    stop: async () => {
      const pid = await direct.readPid();
      if (supervised) await stopService(service);
      else if (pid !== null && direct.alive(pid)) direct.kill(pid);
      if (pid === null) return;
      const deadline = clock.now() + STOP_WAIT_MS;
      while (direct.alive(pid) && clock.now() < deadline) await clock.sleep(200);
      if (direct.alive(pid)) throw new Error(`Relay (pid ${pid}) did not stop within ${STOP_WAIT_MS / 1000}s`);
      await direct.releasePid(pid);
    },
    start: supervised
      ? () => startService(service)
      : async () => {
          const started = direct.spawnServer();
          if (started !== null) await direct.writePid(started);
        },
  };
}
