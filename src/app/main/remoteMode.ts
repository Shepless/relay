import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseJsonc, withSetting } from '../engine/jsonc';

export type DesktopMode = 'local' | 'remote';

export interface DesktopServerProfile {
  mode: DesktopMode;
  url: string;
  sshHost: string;
}

/** Validates a remote Relay Server URL (`http://` or `https://`). */
export function normalizeRemoteServerUrl(raw: string): string | null {
  const trimmed = raw.trim().replace(/\/+$/, '');
  if (!trimmed) {
    return null;
  }
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:' && u.protocol !== 'http:') {
      return null;
    }
    return u.origin;
  } catch {
    return null;
  }
}

/** Reads the Dual-Mode desktop profile (`local` vs `remote`) from `<relayHome>/settings.json`. */
export function readDesktopServerProfile(relayHomeDir: string): DesktopServerProfile {
  try {
    const file = path.join(relayHomeDir, 'settings.json');
    if (!fs.existsSync(file)) {
      return { mode: 'local', url: '', sshHost: '' };
    }
    const parsed = parseJsonc(fs.readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    const rawMode = parsed?.['desktop.mode'];
    const rawUrl = typeof parsed?.['desktop.remoteUrl'] === 'string' ? normalizeRemoteServerUrl(parsed['desktop.remoteUrl']) ?? '' : '';
    const rawSsh = typeof parsed?.['desktop.remoteSshHost'] === 'string' ? parsed['desktop.remoteSshHost'].trim() : '';
    const mode: DesktopMode = rawMode === 'remote' && rawUrl ? 'remote' : 'local';
    return { mode, url: rawUrl, sshHost: rawSsh };
  } catch {
    return { mode: 'local', url: '', sshHost: '' };
  }
}

/** Persists the Dual-Mode desktop profile into `<relayHome>/settings.json` while preserving JSONC comments. */
export function writeDesktopServerProfile(relayHomeDir: string, patch: Partial<DesktopServerProfile>): DesktopServerProfile {
  const current = readDesktopServerProfile(relayHomeDir);
  const next: DesktopServerProfile = {
    mode: patch.mode ?? current.mode,
    url: patch.url !== undefined ? normalizeRemoteServerUrl(patch.url) ?? '' : current.url,
    sshHost: patch.sshHost !== undefined ? patch.sshHost.trim() : current.sshHost,
  };
  if (next.mode === 'remote' && !next.url) {
    next.mode = 'local';
  }
  fs.mkdirSync(relayHomeDir, { recursive: true });
  const file = path.join(relayHomeDir, 'settings.json');
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
  text = withSetting(text, 'desktop.mode', next.mode);
  text = withSetting(text, 'desktop.remoteUrl', next.url);
  text = withSetting(text, 'desktop.remoteSshHost', next.sshHost);
  fs.writeFileSync(file, text);
  return next;
}

/** Builds a VS Code Remote-SSH URI for opening a remote server project folder directly from Mac Relay.app. */
export function buildRemoteSshUri(sshHost: string, remoteFolder: string, editor: 'vscode' | 'cursor' = 'vscode'): string | null {
  const host = sshHost.trim();
  const folder = remoteFolder.trim();
  if (!host || !folder || !folder.startsWith('/') || /[\s"'`$&;|<>]/.test(host)) {
    return null;
  }
  const scheme = editor === 'cursor' ? 'cursor' : 'vscode';
  const encodedPath = folder.split('/').map(encodeURIComponent).join('/');
  return `${scheme}://vscode-remote/ssh-remote+${encodeURIComponent(host)}${encodedPath}`;
}
