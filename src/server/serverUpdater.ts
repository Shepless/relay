import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';
import { dispatchNotification } from './serverNotify';
import type { UpdaterContext } from './serverTypes';

/** The updater sidecar's base URL, token and port, read from the server's options. */
export function updaterSetup(updaterUrl: string | undefined, token: string | undefined): {
  updaterBase: string;
  updaterToken: string;
  updaterPort: number;
} {
  const updaterBase = updaterUrl?.trim().replace(/\/+$/, '') || '';
  const updaterToken = token?.trim() || '';
  let updaterPort = 0;
  if (updaterBase) {
    try {
      const parsedUpdater = new URL(updaterBase);
      updaterPort = Number(parsedUpdater.port) || (parsedUpdater.protocol === 'https:' ? 443 : 80);
    } catch {
      updaterPort = 0;
    }
  }
  return { updaterBase, updaterToken, updaterPort };
}

function updateDigestFile(homeDir: string): string {
  return path.join(homeDir, 'last-update-digest');
}

export function readLastUpdateDigest(homeDir: string): string | null {
  try {
    const value = fs.readFileSync(updateDigestFile(homeDir), 'utf8').trim();
    return value || null;
  } catch {
    return null;
  }
}

export function writeLastUpdateDigest(homeDir: string, digest: string): void {
  const file = updateDigestFile(homeDir);
  try {
    fs.mkdirSync(homeDir, { recursive: true });
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    fs.writeFileSync(tmp, `${digest}\n`);
    fs.renameSync(tmp, file);
  } catch {
    // ignore persistence failure
  }
}

export async function checkUpdaterStatus(ctx: UpdaterContext): Promise<Record<string, unknown> | null> {
  const { state, homeDir, updaterBase, doFetch } = ctx;
  if (!updaterBase) {
    return null;
  }
  if (state.pendingUpdaterCheck) {
    return state.pendingUpdaterCheck;
  }
  state.pendingUpdaterCheck = (async () => {
    let updater: Record<string, unknown> | null = null;
    try {
      const res = await doFetch(`${updaterBase}/status`, { signal: AbortSignal.timeout(4000) });
      if (res.ok) {
        updater = (await res.json()) as Record<string, unknown>;
      }
    } catch {
      updater = { ok: false, updateAvailable: false, error: 'Updater sidecar unreachable' };
    }
    if (updater && updater.updateAvailable === true) {
      const digest =
        typeof updater.latestDigest === 'string' && updater.latestDigest.trim() ? updater.latestDigest.trim() : null;
      if (digest && digest !== state.lastUpdateDigest) {
        state.lastUpdateDigest = digest;
        writeLastUpdateDigest(homeDir, digest);
        const latestTag =
          typeof updater.latestTag === 'string' && updater.latestTag.trim() ? updater.latestTag.trim() : null;
        dispatchNotification(ctx, {
          title: 'Relay · Update available',
          body: latestTag
            ? `A newer version of Relay (${latestTag}) is ready to install.`
            : 'A newer version of Relay is ready to install.',
          tag: `relay:update:${digest}`,
          url: '/settings/server',
          event: 'updateAvailable',
        });
      }
    }
    return updater;
  })().finally(() => {
    state.pendingUpdaterCheck = null;
  });
  return state.pendingUpdaterCheck;
}

export async function callUpdaterPost(
  ctx: UpdaterContext,
  endpoint: '/apply' | '/restart' | '/backup',
  okFallback: string,
  failFallback: string,
): Promise<{ ok: boolean; status: number; message: string; rolledBack?: boolean }> {
  const { updaterBase, updaterToken, doFetch } = ctx;
  if (!updaterBase) {
    return { ok: false, status: 400, message: 'Relay updater sidecar is not configured (RELAY_UPDATER_URL unset).' };
  }
  try {
    const headers: Record<string, string> = {};
    if (updaterToken) {
      headers['X-Updater-Token'] = updaterToken;
    }
    const res = await doFetch(`${updaterBase}${endpoint}`, { method: 'POST', headers, signal: AbortSignal.timeout(180_000) });
    const body = (await res.json().catch(() => ({}))) as { ok?: boolean; message?: string; rolledBack?: boolean };
    return {
      ok: Boolean(body.ok ?? res.ok),
      status: res.status,
      message: body.message || (res.ok ? okFallback : failFallback),
      ...(typeof body.rolledBack === 'boolean' ? { rolledBack: body.rolledBack } : {}),
    };
  } catch (err) {
    return { ok: false, status: 502, message: err instanceof Error ? err.message : String(err) };
  }
}

export const triggerUpdaterApply = (ctx: UpdaterContext) => callUpdaterPost(ctx, '/apply', 'Update applied.', 'Update failed.');
export const triggerUpdaterRestart = (ctx: UpdaterContext) => callUpdaterPost(ctx, '/restart', 'Restart started.', 'Restart failed.');
export const triggerUpdaterBackup = (ctx: UpdaterContext) => callUpdaterPost(ctx, '/backup', 'Cold backup completed.', 'Cold backup failed.');
