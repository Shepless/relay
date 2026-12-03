#!/usr/bin/env node
/**
 * Reusable, zero-dependency app self-updater sidecar (same pattern as argus-updater).
 * Works for Relay itself inside the VM AND for any Docker Compose app on homeserver.
 *
 * Never updates behind your back: only checks the local registry for new digests, and
 * applies an update ONLY when the app calls `POST /apply` after the owner clicks "Update".
 * `POST /apply` responds 202 Accepted immediately and runs asynchronously so replacing
 * the caller container never drops the HTTP response; clients read `lastResult` via `GET /status`.
 */

import { execFile } from 'node:child_process';
import { timingSafeEqual } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

const BACKUP_STAMP_RE = /^\d{8}-\d{6}(?:-\d+)?$/;

export function pickLatestSemverTag(tags) {
  const parsed = [];
  for (const tag of tags) {
    const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(tag).trim());
    if (m) {
      parsed.push({ raw: String(tag).trim(), nums: [Number(m[1]), Number(m[2]), Number(m[3])] });
    }
  }
  parsed.sort((a, b) => b.nums[0] - a.nums[0] || b.nums[1] - a.nums[1] || b.nums[2] - a.nums[2]);
  return parsed[0]?.raw ?? null;
}

export function createUpdaterConfig(env = process.env) {
  const registry = (env.UPDATER_REGISTRY || '10.99.0.1:5000').replace(/^https?:\/\//i, '').replace(/\/+$/, '');
  const image = (env.UPDATER_IMAGE || 'shepless/relay').replace(/^\/+|\/+$/g, '');
  const tag = env.UPDATER_TAG || 'latest';
  const service = env.UPDATER_SERVICE || 'relay-server';
  return {
    host: env.UPDATER_HOST || '127.0.0.1',
    port: Number(env.UPDATER_PORT || 4179),
    token: (env.UPDATER_TOKEN || env.RELAY_UPDATER_TOKEN || '').trim(),
    registry,
    image,
    tag,
    fullImage: `${registry}/${image}:${tag}`,
    composeFile: env.UPDATER_COMPOSE_FILE || '/opt/relay/docker-compose.yml',
    service,
    container: env.UPDATER_CONTAINER || service,
    selfService: (env.UPDATER_SELF_SERVICE || '').trim(),
    healthUrl: env.UPDATER_HEALTH_URL || '',
    healthTimeoutMs: Math.max(5, Number(env.UPDATER_HEALTH_TIMEOUT_SEC || 30)) * 1000,
    healthSoakMs: Math.max(0, Number(env.UPDATER_HEALTH_SOAK_MS ?? 2000)),
    healthPollMs: Math.max(10, Number(env.UPDATER_HEALTH_POLL_MS ?? 500)),
    healthConsecutive: Math.max(1, Number(env.UPDATER_HEALTH_CONSECUTIVE ?? 2)),
    sqliteProjectsDir: (env.UPDATER_SQLITE_PROJECTS_DIR || '').trim(),
    backupDir: (env.UPDATER_BACKUP_DIR || '/mnt/cold/relay-backups').trim(),
    backupFallbackDir: (env.UPDATER_BACKUP_FALLBACK_DIR || '/home/relay/.relay/backups').trim(),
    backupKeep: Math.max(1, Number(env.UPDATER_BACKUP_KEEP || 10)),
    preHook: env.UPDATER_PRE_HOOK || '',
    rollbackHook: env.UPDATER_ROLLBACK_HOOK || '',
  };
}

export function verifyUpdaterToken(req, expectedToken) {
  if (!expectedToken) {
    return { ok: true };
  }
  const raw = req.headers?.['x-updater-token'];
  const provided = Array.isArray(raw) ? String(raw[0] ?? '').trim() : String(raw ?? '').trim();
  if (!provided) {
    return { ok: false, status: 401, message: 'Missing X-Updater-Token header.' };
  }
  const a = Buffer.from(provided, 'utf8');
  const b = Buffer.from(expectedToken, 'utf8');
  if (a.length !== b.length || !timingSafeEqual(a, b)) {
    return { ok: false, status: 403, message: 'Invalid X-Updater-Token header.' };
  }
  return { ok: true };
}

function isDirWritable(dir) {
  if (!dir) {
    return false;
  }
  try {
    fs.mkdirSync(dir, { recursive: true });
    const probe = path.join(dir, `.relay-write-probe-${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`);
    fs.writeFileSync(probe, '');
    fs.unlinkSync(probe);
    return true;
  } catch {
    return false;
  }
}

/** Picks primaryDir if actually writable (catches root-owned virtiofs dirs), else fallbackDir. */
export function resolveWritableBackupRoot(primaryDir, fallbackDir) {
  if (isDirWritable(primaryDir)) {
    return primaryDir;
  }
  if (fallbackDir && fallbackDir !== primaryDir && isDirWritable(fallbackDir)) {
    return fallbackDir;
  }
  throw new Error(`No writable backup directory available (tried ${primaryDir || '(none)'} and ${fallbackDir || '(none)'}).`);
}

function formatBackupStamp(date = new Date()) {
  const pad = (n) => String(n).padStart(2, '0');
  return [
    date.getUTCFullYear(),
    pad(date.getUTCMonth() + 1),
    pad(date.getUTCDate()),
    '-',
    pad(date.getUTCHours()),
    pad(date.getUTCMinutes()),
    pad(date.getUTCSeconds()),
  ].join('');
}

function listProjectDatabases(projectsDir) {
  if (!projectsDir || !fs.existsSync(projectsDir)) {
    return [];
  }
  const found = [];
  for (const entry of fs.readdirSync(projectsDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const dbPath = path.join(projectsDir, entry.name, 'relay.db');
    try {
      if (fs.statSync(dbPath).isFile()) {
        found.push({ pid: entry.name, dbPath });
      }
    } catch {
      // ignore missing/unreadable
    }
  }
  return found;
}

/**
 * Stages WAL-safe `sqlite3 .backup` snapshots onto local `/tmp` first (avoiding virtiofs/ZFS OFD lock errors),
 * then copies them into `<backupRoot>/<UTC-stamp>/<projectId>/relay.db`, updates `<backupRoot>/latest`, and prunes >`keep`.
 */
export async function backupRelayDatabases({
  projectsDir,
  backupDir,
  fallbackDir,
  keep = 10,
  runCmd,
  now = new Date(),
  tmpBase = os.tmpdir(),
}) {
  const dbs = listProjectDatabases(projectsDir);
  if (dbs.length === 0) {
    return { skipped: true, root: null, backupPath: null, count: 0 };
  }
  const exec =
    runCmd ??
    (async (cmd, args, timeoutMs = 60_000) => {
      const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs });
      return stdout.trim();
    });

  const root = resolveWritableBackupRoot(backupDir, fallbackDir);
  let stamp = formatBackupStamp(now);
  let dest = path.join(root, stamp);
  if (fs.existsSync(dest)) {
    stamp = `${stamp}-${now.getUTCMilliseconds()}`;
    dest = path.join(root, stamp);
  }
  fs.mkdirSync(dest, { recursive: true });

  const stageDir = fs.mkdtempSync(path.join(tmpBase, 'relay-bak-'));
  try {
    for (const { pid, dbPath } of dbs) {
      const stagedFile = path.join(stageDir, `${pid}.relay.db`);
      const escapedStage = stagedFile.replace(/'/g, "''");
      await exec('sqlite3', [dbPath, '.timeout 5000', `.backup '${escapedStage}'`], 60_000);
      const targetDir = path.join(dest, pid);
      fs.mkdirSync(targetDir, { recursive: true });
      fs.copyFileSync(stagedFile, path.join(targetDir, 'relay.db'));
    }
  } finally {
    fs.rmSync(stageDir, { recursive: true, force: true });
  }

  // Atomically update relative `latest` symlink
  const latestLink = path.join(root, 'latest');
  const tmpLink = path.join(root, `.latest-${process.pid}-${Date.now()}`);
  try {
    fs.symlinkSync(stamp, tmpLink);
    fs.renameSync(tmpLink, latestLink);
  } catch {
    fs.rmSync(tmpLink, { force: true });
  }

  // Prune old timestamped backup directories beyond `keep`
  const maxKeep = Math.max(1, Number(keep) || 10);
  const dirs = fs
    .readdirSync(root, { withFileTypes: true })
    .filter((e) => e.isDirectory() && BACKUP_STAMP_RE.test(e.name))
    .map((e) => e.name)
    .sort((a, b) => b.localeCompare(a));
  for (const old of dirs.slice(maxKeep)) {
    fs.rmSync(path.join(root, old), { recursive: true, force: true });
  }

  return { skipped: false, root, backupPath: dest, count: dbs.length };
}

/** Restores `relay.db` snapshots from `backupPath` (or `<backupDir>/latest` / `<fallbackDir>/latest`) after removing stale WAL/SHM. */
export function restoreRelayDatabases({ projectsDir, backupPath, backupDir, fallbackDir }) {
  if (!projectsDir || !fs.existsSync(projectsDir)) {
    return { restored: 0, from: null };
  }
  const candidates = [backupPath, backupDir ? path.join(backupDir, 'latest') : null, fallbackDir ? path.join(fallbackDir, 'latest') : null].filter(Boolean);
  let snapDir = null;
  for (const cand of candidates) {
    try {
      if (fs.statSync(cand).isDirectory()) {
        snapDir = cand;
        break;
      }
    } catch {
      // try next candidate
    }
  }
  if (!snapDir) {
    return { restored: 0, from: null };
  }

  let restored = 0;
  for (const entry of fs.readdirSync(snapDir, { withFileTypes: true })) {
    if (!entry.isDirectory()) {
      continue;
    }
    const src = path.join(snapDir, entry.name, 'relay.db');
    const targetDir = path.join(projectsDir, entry.name);
    if (!fs.existsSync(src) || !fs.existsSync(targetDir)) {
      continue;
    }
    const target = path.join(targetDir, 'relay.db');
    fs.rmSync(`${target}-wal`, { force: true });
    fs.rmSync(`${target}-shm`, { force: true });
    fs.copyFileSync(src, target);
    restored++;
  }
  return { restored, from: snapDir };
}

export function createUpdaterController(config, deps = {}) {
  const runCmd =
    deps.runCmd ??
    (async (cmd, args, timeoutMs = 120_000) => {
      const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs });
      return stdout.trim();
    });
  const doFetch = deps.fetchImpl ?? fetch;
  const doBackup = deps.backupFn ?? backupRelayDatabases;
  const doRestore = deps.restoreFn ?? restoreRelayDatabases;

  let busy = false;
  let lastResult = null;
  let activePromise = null;

  const inspectContainerImage = async (containerName) => {
    try {
      const imageId = await runCmd('docker', ['inspect', '--format', '{{.Image}}', containerName], 10_000);
      return imageId || null;
    } catch {
      return null;
    }
  };

  const inspectRunningDigest = async () => {
    const imageId = await inspectContainerImage(config.container);
    if (!imageId) {
      return { imageId: null, repoDigest: null };
    }
    try {
      const digestsRaw = await runCmd('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', imageId], 10_000);
      const digests = JSON.parse(digestsRaw || '[]');
      const match = Array.isArray(digests) ? digests.find((d) => typeof d === 'string' && d.includes(`/${config.image}@`)) : null;
      const repoDigest = match ? match.split('@')[1] || null : null;
      return { imageId, repoDigest };
    } catch {
      // Under Docker 29+ containerd image store, rebuilding/retagging `:latest` locally can drop the
      // old image ref from `docker image inspect` while the container is still running it. Keep
      // `imageId` intact so `/status` accurately reports `updateAvailable: true`.
      return { imageId, repoDigest: null };
    }
  };

  const getStatus = async () => {
    const { imageId, repoDigest } = await inspectRunningDigest();
    let latestDigest = null;
    let latestTag = null;
    let error;
    try {
      const res = await doFetch(`http://${config.registry}/v2/${config.image}/manifests/${encodeURIComponent(config.tag)}`, {
        method: 'HEAD',
        headers: { Accept: MANIFEST_ACCEPT },
        signal: AbortSignal.timeout(5000),
      });
      if (res.ok) {
        latestDigest = res.headers.get('docker-content-digest')?.trim() || null;
      } else {
        error = `Registry HTTP ${res.status}`;
      }
      const tagsRes = await doFetch(`http://${config.registry}/v2/${config.image}/tags/list`, { signal: AbortSignal.timeout(5000) });
      if (tagsRes.ok) {
        const body = await tagsRes.json();
        if (Array.isArray(body?.tags)) {
          latestTag = pickLatestSemverTag(body.tags);
        }
      }
    } catch (err) {
      error = err instanceof Error ? err.message : String(err);
    }
    return {
      ok: true,
      registry: config.registry,
      image: config.image,
      runningDigest: repoDigest,
      latestDigest,
      latestTag,
      // Treat locally-built containers (imageId present, repoDigest null) as updatable when registry has a manifest.
      updateAvailable: Boolean(latestDigest && imageId && (!repoDigest || latestDigest !== repoDigest)),
      busy,
      lastResult,
      ...(error ? { error } : {}),
    };
  };

  const checkHealthOnce = async () => {
    if (config.healthUrl) {
      try {
        const res = await doFetch(config.healthUrl, { signal: AbortSignal.timeout(2000) });
        if (res.status !== 200) {
          return false;
        }
        const body = await res.json().catch(() => null);
        return Boolean(body && typeof body === 'object' && body.ok === true);
      } catch {
        return false;
      }
    }
    try {
      const status = await runCmd(
        'docker',
        ['inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', config.container],
        5000,
      );
      return status === 'healthy' || status === 'running';
    } catch {
      return false;
    }
  };

  /** Requires 2 consecutive HTTP 200 `{ ok: true }` checks separated by a 2s stability soak before declaring healthy. */
  const waitHealthy = async () => {
    const timeoutMs = config.healthTimeoutMs;
    const required = Math.max(1, config.healthConsecutive ?? 2);
    const baseSoak = config.healthSoakMs ?? 2000;
    const basePoll = config.healthPollMs ?? 500;
    const soakMs = timeoutMs < 5000 ? Math.min(baseSoak, Math.max(5, Math.floor(timeoutMs / 4))) : baseSoak;
    const pollMs = timeoutMs < 5000 ? Math.min(basePoll, Math.max(5, Math.floor(timeoutMs / 6))) : basePoll;

    const deadline = Date.now() + timeoutMs;
    let consecutive = 0;
    while (Date.now() <= deadline) {
      const healthy = await checkHealthOnce();
      if (healthy) {
        consecutive++;
        if (consecutive >= required) {
          return true;
        }
        const remaining = deadline - Date.now();
        if (remaining <= 0) {
          return false;
        }
        await new Promise((r) => setTimeout(r, Math.min(soakMs, remaining)));
        continue;
      }
      consecutive = 0;
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return false;
      }
      await new Promise((r) => setTimeout(r, Math.min(pollMs, remaining)));
    }
    return false;
  };

  const rollbackTo = async (previousImageId, backupPath, previousDigest = null) => {
    if (!previousImageId && !previousDigest) {
      return { rolledBack: false, healthy: false };
    }
    try {
      let tagged = false;
      if (previousImageId) {
        try {
          await runCmd('docker', ['tag', previousImageId, config.fullImage], 15_000);
          tagged = true;
        } catch {
          // Under containerd image store the previous untagged image may have been dropped; fall back to pulling its digest from the immutable local registry.
        }
      }
      if (!tagged) {
        const digestRef = previousDigest || (previousImageId?.startsWith('sha256:') ? previousImageId : null);
        if (!digestRef) {
          return { rolledBack: false, healthy: false };
        }
        const pinned = `${config.registry}/${config.image}@${digestRef}`;
        await runCmd('docker', ['pull', pinned], 120_000);
        await runCmd('docker', ['tag', pinned, config.fullImage], 15_000);
      }
      await runCmd('docker', ['compose', '-f', config.composeFile, 'up', '-d', '--no-deps', '--pull', 'never', config.service], 60_000);
      let healthy = await waitHealthy();
      const canRestore = Boolean(backupPath || config.sqliteProjectsDir || config.rollbackHook);
      if (!healthy && canRestore) {
        // Restore pre-update DB snapshot (e.g. if failed release bumped SQLite schema user_version) and retry start
        await runCmd('docker', ['compose', '-f', config.composeFile, 'stop', config.service], 35_000).catch(() => undefined);
        if (config.sqliteProjectsDir || backupPath) {
          await doRestore({
            projectsDir: config.sqliteProjectsDir,
            backupPath,
            backupDir: config.backupDir,
            fallbackDir: config.backupFallbackDir,
          });
        }
        if (config.rollbackHook) {
          await runCmd('bash', ['-euo', 'pipefail', '-c', config.rollbackHook], 60_000);
        }
        await runCmd('docker', ['compose', '-f', config.composeFile, 'up', '-d', '--no-deps', '--pull', 'never', config.service], 60_000);
        healthy = await waitHealthy();
      }
      return { rolledBack: true, healthy };
    } catch {
      return { rolledBack: false, healthy: false };
    }
  };

  const scheduleSelfRecreate = async (targetImageId) => {
    if (!config.selfService || config.selfService === config.service || !targetImageId) {
      return;
    }
    try {
      const selfImageId = await inspectContainerImage(config.selfService);
      if (!selfImageId || selfImageId === targetImageId) {
        return;
      }
      const composeDir = path.dirname(config.composeFile);
      const q = (s) => `'${String(s).replace(/'/g, "'\\''")}'`;
      const args = [
        'run',
        '--rm',
        '-d',
        '--user',
        '0',
        '--name',
        `${config.selfService}-recreate-${Date.now()}`,
        '-v',
        '/var/run/docker.sock:/var/run/docker.sock',
        '-v',
        `${composeDir}:${composeDir}:ro`,
      ];
      if (fs.existsSync('/etc/relay/server.env')) {
        args.push('-v', '/etc/relay/server.env:/etc/relay/server.env:ro');
      }
      args.push(
        '--entrypoint',
        'sh',
        config.fullImage,
        '-c',
        `sleep 2 && docker compose -f ${q(config.composeFile)} up -d --no-deps --pull never ${q(config.selfService)}`,
      );
      await runCmd('docker', args, 30_000);
    } catch {
      // Never fail a healthy server update if optional sidecar self-recreate cannot be scheduled.
    }
  };

  const applyUpdate = async () => {
    if (busy) {
      return { ok: false, status: 409, message: 'An update is already in progress.' };
    }
    busy = true;
    let before = { imageId: null, repoDigest: null };
    let containerTouched = false;
    let backupPath = null;
    try {
      before = await inspectRunningDigest();
      // Pull BEFORE stopping or backing up so there is no write-loss window during image download.
      await runCmd('docker', ['compose', '-f', config.composeFile, 'pull', config.service], 180_000);
      containerTouched = true;

      if (config.sqliteProjectsDir || config.preHook) {
        // Stop service before snapshot so SQLite WAL is cleanly quiesced.
        await runCmd('docker', ['compose', '-f', config.composeFile, 'stop', config.service], 35_000);
        if (config.sqliteProjectsDir) {
          const bak = await doBackup({
            projectsDir: config.sqliteProjectsDir,
            backupDir: config.backupDir,
            fallbackDir: config.backupFallbackDir,
            keep: config.backupKeep,
            runCmd,
          });
          backupPath = bak?.backupPath ?? null;
        }
        if (config.preHook) {
          await runCmd('bash', ['-euo', 'pipefail', '-c', config.preHook], 60_000);
        }
      }

      await runCmd('docker', ['compose', '-f', config.composeFile, 'up', '-d', '--no-deps', config.service], 60_000);

      const healthy = await waitHealthy();
      if (!healthy) {
        const rb = await rollbackTo(before.imageId, backupPath, before.repoDigest);
        const msg = rb.healthy
          ? 'New image failed health check; rolled back to previous working image.'
          : rb.rolledBack
            ? 'New image failed health check; rollback attempted but container did not report healthy.'
            : 'New image failed health check and no previous image was available for rollback.';
        lastResult = { ok: false, rolledBack: rb.rolledBack, rolledBackHealthy: rb.healthy, at: Date.now(), message: msg };
        return { ok: false, status: 500, rolledBack: rb.rolledBack, rolledBackHealthy: rb.healthy, message: msg };
      }

      // Never run daemon-wide `docker image prune -f` here: it would delete rollback images of other stacks.
      const after = await inspectRunningDigest();
      lastResult = { ok: true, rolledBack: false, at: Date.now(), digest: after.repoDigest, message: 'Updated and healthy.' };
      await scheduleSelfRecreate(after.imageId);
      return { ok: true, status: 200, digest: after.repoDigest, message: 'Updated and healthy.' };
    } catch (err) {
      const reason = err instanceof Error ? err.message : String(err);
      let rb = { rolledBack: false, healthy: false };
      if (containerTouched && (before.imageId || before.repoDigest)) {
        rb = await rollbackTo(before.imageId, backupPath, before.repoDigest);
      }
      const message = rb.healthy ? `${reason} — rolled back cleanly to previous image.` : reason;
      lastResult = { ok: false, rolledBack: rb.rolledBack, rolledBackHealthy: rb.healthy, at: Date.now(), message };
      return { ok: false, status: 500, rolledBack: rb.rolledBack, rolledBackHealthy: rb.healthy, message };
    } finally {
      busy = false;
    }
  };

  /** Cleanly stops and starts the service with the same 2-check health soak (no image pull). */
  const restartService = async () => {
    if (busy) {
      return { ok: false, status: 409, message: 'An update or restart is already in progress.' };
    }
    busy = true;
    try {
      await runCmd('docker', ['compose', '-f', config.composeFile, 'stop', config.service], 35_000);
      await runCmd('docker', ['compose', '-f', config.composeFile, 'up', '-d', '--no-deps', '--pull', 'never', config.service], 60_000);
      const healthy = await waitHealthy();
      if (!healthy) {
        const message = 'Service restarted but did not pass health checks.';
        lastResult = { ok: false, rolledBack: false, at: Date.now(), message };
        return { ok: false, status: 500, message };
      }
      lastResult = { ok: true, rolledBack: false, at: Date.now(), message: 'Restarted and healthy.' };
      return { ok: true, status: 200, message: 'Restarted and healthy.' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastResult = { ok: false, rolledBack: false, at: Date.now(), message };
      return { ok: false, status: 500, message };
    } finally {
      busy = false;
    }
  };

  /** Starts update asynchronously (for HTTP callers about to be restarted by compose). */
  const startUpdateAsync = () => {
    if (busy) {
      return { accepted: false, status: 409, message: 'An update or restart is already in progress.' };
    }
    activePromise = applyUpdate().finally(() => {
      activePromise = null;
    });
    return { accepted: true, status: 202, message: 'Update started. The service will restart shortly.' };
  };

  /** Starts restart asynchronously (for HTTP callers about to be restarted by compose). */
  const startRestartAsync = () => {
    if (busy) {
      return { accepted: false, status: 409, message: 'An update or restart is already in progress.' };
    }
    activePromise = restartService().finally(() => {
      activePromise = null;
    });
    return { accepted: true, status: 202, message: 'Restart started. Reconnecting shortly.' };
  };

  /** Triggers an on-demand WAL-safe SQLite cold backup without restarting the container. */
  const backupNow = async () => {
    if (busy) {
      return { ok: false, status: 409, message: 'An update or restart is already in progress.' };
    }
    if (!config.sqliteProjectsDir) {
      return { ok: false, status: 400, message: 'SQLite backup directory is not configured.' };
    }
    busy = true;
    try {
      const bak = await doBackup({
        projectsDir: config.sqliteProjectsDir,
        backupDir: config.backupDir,
        fallbackDir: config.backupFallbackDir,
        keep: config.backupKeep,
        runCmd,
      });
      if (!bak || bak.skipped) {
        return { ok: true, status: 200, message: 'No project databases found to back up.' };
      }
      return {
        ok: true,
        status: 200,
        backupPath: bak.backupPath,
        count: bak.count,
        message: `Backed up ${bak.count} database${bak.count === 1 ? '' : 's'} to ${path.basename(bak.backupPath)}.`,
      };
    } catch (err) {
      return { ok: false, status: 500, message: err instanceof Error ? err.message : String(err) };
    } finally {
      busy = false;
    }
  };

  return { getStatus, applyUpdate, startUpdateAsync, restartService, startRestartAsync, backupNow, waitForActive: () => activePromise };
}

export function startUpdaterServer(config = createUpdaterConfig(), deps = {}) {
  const ctrl = createUpdaterController(config, deps);
  const server = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url || '/', `http://${req.headers.host || 'localhost'}`);
      if (url.pathname === '/status' && req.method === 'GET') {
        const status = await ctrl.getStatus();
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(status));
        return;
      }
      if (url.pathname === '/backup' && req.method === 'POST') {
        const auth = verifyUpdaterToken(req, config.token);
        if (!auth.ok) {
          res.writeHead(auth.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, message: auth.message }));
          return;
        }
        const result = await ctrl.backupNow();
        res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
        return;
      }
      if ((url.pathname === '/apply' || url.pathname === '/restart') && req.method === 'POST') {
        const auth = verifyUpdaterToken(req, config.token);
        if (!auth.ok) {
          res.writeHead(auth.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, message: auth.message }));
          return;
        }
        const sync = url.searchParams.get('sync') === '1';
        const isRestart = url.pathname === '/restart';
        if (sync) {
          const result = isRestart ? await ctrl.restartService() : await ctrl.applyUpdate();
          res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(result));
        } else {
          const started = isRestart ? ctrl.startRestartAsync() : ctrl.startUpdateAsync();
          res.writeHead(started.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: started.accepted, ...started }));
        }
        return;
      }
      res.writeHead(404, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, message: 'Not found' }));
    })().catch((err) => {
      res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: false, message: err instanceof Error ? err.message : String(err) }));
    });
  });

  return new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(config.port, config.host, () => {
      server.off('error', reject);
      const addr = server.address();
      const port = typeof addr === 'object' && addr ? addr.port : config.port;
      resolve({ server, port, host: config.host, close: () => new Promise((r) => server.close(() => r())) });
    });
  });
}

if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = createUpdaterConfig();
  void startUpdaterServer(cfg).then(({ host, port }) => {
    console.log(`[app-updater] watching ${cfg.fullImage} for service ${cfg.service} on http://${host}:${port}`);
  });
}
