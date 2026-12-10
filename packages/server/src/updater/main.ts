// The `relay-updater` program: the zero-dependency sidecar and the only holder of `/var/run/docker.sock`. It updates
// and restarts the Relay container, backs Relay up and proves each backup restores, and runs Docker builds and Compose
// previews for the server. Only `node:*` modules may be imported anywhere under `updater/` (lint and a fitness gate check).
import { join } from 'node:path';
import { Updater } from './apply';
import { newestBackupAt } from './backup';
import { commandRunner, commandSpawner, runCommand } from './commands';
import { updaterConfig } from './config';
import { healthOnce, realClock } from './health';
import { listenApi } from './http';
import { Previews } from './previews';
import { MANIFEST_ACCEPT, registryVersion } from './registry';
import { ReleaseJobs } from './release-jobs';
import { globalDbProjects } from './workspace';

const config = updaterConfig(process.env);
if (config.token === '') {
  process.stderr.write('relay-updater: UPDATER_TOKEN is required; refusing to serve Docker without one\n');
  process.exit(1);
}

/** The registry's digest for the watched tag, or null when the registry cannot say. */
async function latestDigest(): Promise<string | null> {
  try {
    const answer = await fetch(`http://${config.registry}/v2/${config.image}/manifests/${encodeURIComponent(config.tag)}`, {
      method: 'HEAD',
      headers: { accept: MANIFEST_ACCEPT },
      signal: AbortSignal.timeout(5_000),
    });
    return answer.ok ? answer.headers.get('docker-content-digest')?.trim() || null : null;
  } catch {
    return null;
  }
}

// a digest names immutable content, so its version is read once and kept (bounded: only the newest digest is ever asked)
let versionOf: { readonly digest: string; readonly version: string | null } | null = null;

/** The `RELAY_VERSION` of the image behind `digest`, or null when the registry cannot say. */
async function latestVersion(digest: string): Promise<string | null> {
  if (versionOf?.digest === digest) return versionOf.version;
  const version = await registryVersion(fetch, config.registry, config.image, digest);
  // an unanswered registry is retried on the next look rather than remembered as "no version"
  if (version !== null) versionOf = { digest, version };
  return version;
}

const projectPath = globalDbProjects(join(config.relayHome, 'global.db'));
const updater = new Updater({ config, run: runCommand, clock: realClock, healthy: () => healthOnce(config.healthUrl), latestDigest, latestVersion });
// preview recipes are the agent's writing: Compose runs them without this sidecar's token or settings to interpolate
const previews = new Previews({ run: commandRunner({ PATH: process.env['PATH'], HOME: process.env['HOME'] }), projectPath, host: config.previewHost });
// release builds run the project's own Dockerfile: the Docker CLI gets what it needs to reach the daemon, not this sidecar's token
const dockerEnv = Object.fromEntries(['PATH', 'HOME', 'DOCKER_HOST', 'DOCKER_CONFIG'].flatMap((key) => (process.env[key] === undefined ? [] : [[key, process.env[key]]])));
const releases = new ReleaseJobs({ run: commandRunner(dockerEnv), spawn: commandSpawner(dockerEnv), projectPath });
const server = await listenApi({ token: config.token, updater, previews, run: runCommand, projectPath, releases }, config.host, config.port);
process.stdout.write(`relay-updater: serving on http://${config.host}:${config.port} for service ${config.service}\n`);

// a sidecar stopped between `compose stop` and `compose up` would otherwise leave Relay down for good
updater.startRecovery();

/** The scheduled drill; its outcome is kept on the Updater and answered by `/status`. */
async function drill(): Promise<void> {
  const outcome = await updater.drill();
  if (outcome === null) return;
  const verdict = outcome.ok ? 'passed' : `FAILED: ${outcome.problems.join('; ')}`;
  (outcome.ok ? process.stdout : process.stderr).write(`relay-updater: drill of ${outcome.backup ?? '(no backup)'} (${outcome.databases} databases) ${verdict}\n`);
}

if (config.drillEveryMs > 0) {
  // due one period after the newest backup, so a sidecar restarted more often than the period still drills
  const newest = await newestBackupAt(config.backupDir);
  const firstIn = newest === null ? 0 : Math.max(0, newest + config.drillEveryMs - Date.now());
  setTimeout(() => {
    void drill();
    setInterval(() => void drill(), config.drillEveryMs);
  }, firstIn);
}

/** Stops serving, lets a running update or restart finish (Relay must not be left stopped), then exits. */
function shutDown(): void {
  server.close();
  void (updater.settled() ?? Promise.resolve()).finally(() => process.exit(0));
}

for (const signal of ['SIGTERM', 'SIGINT'] as const) process.once(signal, shutDown);
