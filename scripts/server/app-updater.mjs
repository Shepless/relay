#!/usr/bin/env node
/**
 * Reusable, zero-dependency app self-updater sidecar (same pattern as argus-updater).
 * Works for Relay itself inside the VM AND for any Docker Compose app on homeserver.
 *
 * Never updates behind your back: only checks the local registry for new digests, and
 * applies an update ONLY when the app calls `POST /apply` after the owner clicks "Update".
 *
 * Environment variables:
 *   UPDATER_HOST               Bind host (default `127.0.0.1`)
 *   UPDATER_PORT               Bind port (default `4179`)
 *   UPDATER_REGISTRY           Local registry host:port (default `10.99.0.1:5000`)
 *   UPDATER_IMAGE              Repository name without registry prefix (e.g. `shepless/relay`)
 *   UPDATER_TAG                Tag to track (default `latest`)
 *   UPDATER_COMPOSE_FILE       Path to docker-compose file (default `/opt/relay/docker-compose.yml`)
 *   UPDATER_SERVICE            Compose service name to update (default `relay-server`)
 *   UPDATER_CONTAINER          Optional explicit container name (defaults to `UPDATER_SERVICE`)
 *   UPDATER_HEALTH_URL         Optional HTTP health endpoint returning 200 (falls back to Docker HEALTHCHECK)
 *   UPDATER_HEALTH_TIMEOUT_SEC Seconds to wait for healthy status before auto-rollback (default `30`)
 *   UPDATER_PRE_HOOK           Optional shell command run BEFORE pulling (e.g. backup DB / drain live-runner)
 */

import { execFile } from 'node:child_process';
import * as http from 'node:http';
import { promisify } from 'node:util';

const execFileAsync = promisify(execFile);

const MANIFEST_ACCEPT = [
  'application/vnd.oci.image.index.v1+json',
  'application/vnd.docker.distribution.manifest.list.v2+json',
  'application/vnd.oci.image.manifest.v1+json',
  'application/vnd.docker.distribution.manifest.v2+json',
].join(', ');

function pickLatestSemverTag(tags) {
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
    registry,
    image,
    tag,
    fullImage: `${registry}/${image}:${tag}`,
    composeFile: env.UPDATER_COMPOSE_FILE || '/opt/relay/docker-compose.yml',
    service,
    container: env.UPDATER_CONTAINER || service,
    healthUrl: env.UPDATER_HEALTH_URL || '',
    healthTimeoutMs: Math.max(5, Number(env.UPDATER_HEALTH_TIMEOUT_SEC || 30)) * 1000,
    preHook: env.UPDATER_PRE_HOOK || '',
  };
}

export function createUpdaterController(config, deps = {}) {
  const runCmd =
    deps.runCmd ??
    (async (cmd, args, timeoutMs = 120_000) => {
      const { stdout } = await execFileAsync(cmd, args, { timeout: timeoutMs });
      return stdout.trim();
    });
  const doFetch = deps.fetchImpl ?? fetch;

  let busy = false;
  let lastResult = null;

  const inspectRunningDigest = async () => {
    try {
      const imageId = await runCmd('docker', ['inspect', '--format', '{{.Image}}', config.container], 10_000);
      if (!imageId) {
        return { imageId: null, repoDigest: null };
      }
      const digestsRaw = await runCmd('docker', ['image', 'inspect', '--format', '{{json .RepoDigests}}', imageId], 10_000);
      const digests = JSON.parse(digestsRaw || '[]');
      const match = Array.isArray(digests) ? digests.find((d) => typeof d === 'string' && d.includes(`/${config.image}@`)) : null;
      const repoDigest = match ? match.split('@')[1] || null : null;
      return { imageId, repoDigest };
    } catch {
      return { imageId: null, repoDigest: null };
    }
  };

  const getStatus = async () => {
    const { repoDigest } = await inspectRunningDigest();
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
      updateAvailable: Boolean(latestDigest && repoDigest && latestDigest !== repoDigest),
      busy,
      lastResult,
      ...(error ? { error } : {}),
    };
  };

  const waitHealthy = async () => {
    const deadline = Date.now() + config.healthTimeoutMs;
    while (Date.now() <= deadline) {
      if (config.healthUrl) {
        try {
          const res = await doFetch(config.healthUrl, { signal: AbortSignal.timeout(2000) });
          if (res.ok) {
            return true;
          }
        } catch {
          // retry
        }
      } else {
        try {
          const status = await runCmd('docker', ['inspect', '--format', '{{if .State.Health}}{{.State.Health.Status}}{{else}}{{.State.Status}}{{end}}', config.container], 5000);
          if (status === 'healthy' || status === 'running') {
            return true;
          }
        } catch {
          // retry
        }
      }
      await new Promise((r) => setTimeout(r, 500));
    }
    return false;
  };

  const applyUpdate = async () => {
    if (busy) {
      return { ok: false, status: 409, message: 'An update is already in progress.' };
    }
    busy = true;
    try {
      const before = await inspectRunningDigest();
      if (config.preHook) {
        await runCmd('bash', ['-euo', 'pipefail', '-c', config.preHook], 60_000);
      }
      await runCmd('docker', ['compose', '-f', config.composeFile, 'pull', config.service], 180_000);
      await runCmd('docker', ['compose', '-f', config.composeFile, 'up', '-d', '--no-deps', config.service], 60_000);

      const healthy = await waitHealthy();
      if (!healthy) {
        let rolledBack = false;
        if (before.imageId) {
          try {
            await runCmd('docker', ['tag', before.imageId, config.fullImage], 15_000);
            await runCmd('docker', ['compose', '-f', config.composeFile, 'up', '-d', '--no-deps', '--pull', 'never', config.service], 60_000);
            rolledBack = true;
          } catch {
            rolledBack = false;
          }
        }
        lastResult = { ok: false, rolledBack, at: Date.now(), message: 'New container failed health check; rolled back to previous image.' };
        return { ok: false, status: 500, rolledBack, message: lastResult.message };
      }

      // Clean up dangling old layers silently
      await runCmd('docker', ['image', 'prune', '-f'], 30_000).catch(() => undefined);
      const after = await inspectRunningDigest();
      lastResult = { ok: true, rolledBack: false, at: Date.now(), digest: after.repoDigest, message: 'Updated and healthy.' };
      return { ok: true, status: 200, digest: after.repoDigest, message: 'Updated and healthy.' };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      lastResult = { ok: false, rolledBack: false, at: Date.now(), message };
      return { ok: false, status: 500, message };
    } finally {
      busy = false;
    }
  };

  return { getStatus, applyUpdate };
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
      if (url.pathname === '/apply' && req.method === 'POST') {
        const result = await ctrl.applyUpdate();
        res.writeHead(result.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(result));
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

// Direct CLI execution
if (import.meta.url === `file://${process.argv[1]}`) {
  const cfg = createUpdaterConfig();
  void startUpdaterServer(cfg).then(({ host, port }) => {
    console.log(`[app-updater] watching ${cfg.fullImage} for service ${cfg.service} on http://${host}:${port}`);
  });
}
