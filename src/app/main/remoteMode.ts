import * as fs from 'node:fs';
import * as path from 'node:path';
import { parseJsonc, withSetting } from '../engine/jsonc';

export const DEFAULT_REMOTE_SERVER_URL = 'https://relay.shepless.uk';

export interface DesktopServerProfile {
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

/** Reads the remote Relay Server profile from `<relayHome>/settings.json`, defaulting to `https://relay.shepless.uk`. */
export function readDesktopServerProfile(relayHomeDir: string): DesktopServerProfile {
  try {
    const file = path.join(relayHomeDir, 'settings.json');
    if (!fs.existsSync(file)) {
      return { url: DEFAULT_REMOTE_SERVER_URL, sshHost: '' };
    }
    const parsed = parseJsonc(fs.readFileSync(file, 'utf8')) as Record<string, unknown> | null;
    const rawUrl = typeof parsed?.['desktop.remoteUrl'] === 'string' ? normalizeRemoteServerUrl(parsed['desktop.remoteUrl']) : null;
    const rawSsh = typeof parsed?.['desktop.remoteSshHost'] === 'string' ? parsed['desktop.remoteSshHost'].trim() : '';
    return { url: rawUrl ?? DEFAULT_REMOTE_SERVER_URL, sshHost: rawSsh };
  } catch {
    return { url: DEFAULT_REMOTE_SERVER_URL, sshHost: '' };
  }
}

/** Persists the remote Relay Server profile into `<relayHome>/settings.json` while preserving JSONC comments. */
export function writeDesktopServerProfile(relayHomeDir: string, patch: Partial<DesktopServerProfile>): DesktopServerProfile {
  const current = readDesktopServerProfile(relayHomeDir);
  const next: DesktopServerProfile = {
    url: patch.url !== undefined ? normalizeRemoteServerUrl(patch.url) ?? DEFAULT_REMOTE_SERVER_URL : current.url,
    sshHost: patch.sshHost !== undefined ? patch.sshHost.trim() : current.sshHost,
  };
  fs.mkdirSync(relayHomeDir, { recursive: true });
  const file = path.join(relayHomeDir, 'settings.json');
  let text = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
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
