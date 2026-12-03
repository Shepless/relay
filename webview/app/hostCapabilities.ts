/**
 * Single source of truth for host-environment capabilities across the webview UI.
 * Replaces scattered `document.documentElement.dataset.relayWeb === '1'` DOM sniffing.
 */
export type HostKind = 'web' | 'electron' | 'vscode';

export interface HostCapabilities {
  readonly kind: HostKind;
  readonly isWeb: boolean;
  /** Built-in Server & Project Logs viewer (Settings › Logs). */
  readonly hasServerLogs: boolean;
  /** Server status & click-to-update row in Settings › General. */
  readonly hasServerStatus: boolean;
  /** Browser `<input type="file">` upload in Composer instead of native Electron file dialog. */
  readonly usesBrowserFileUpload: boolean;
  /** Rewrite `/api/file/*` URLs for local media/HTML previews in Viewer. */
  readonly usesServerFileUrls: boolean;
  /** Compact mobile bottom-tab navigation when viewport is narrow (< 600px). */
  readonly hasMobileNav: boolean;
  /** Global raw-host terminal view routed via Cloudflare Tunnel (/terminal/*). */
  readonly hasHostTerminal: boolean;
}

import { hostAdapter } from './hostAdapter';

export function getHostKind(): HostKind {
  return hostAdapter().kind;
}

export function hostCapabilities(): HostCapabilities {
  return hostAdapter().capabilities;
}
