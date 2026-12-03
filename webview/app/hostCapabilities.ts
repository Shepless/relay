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

export function getHostKind(): HostKind {
  if (typeof document !== 'undefined' && document.documentElement.dataset.relayWeb === '1') {
    return 'web';
  }
  if (typeof window !== 'undefined' && typeof (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === 'function') {
    return 'vscode';
  }
  return 'electron';
}

export function hostCapabilities(): HostCapabilities {
  const kind = getHostKind();
  const isWeb = kind === 'web';
  return {
    kind,
    isWeb,
    hasServerLogs: isWeb,
    hasServerStatus: isWeb,
    usesBrowserFileUpload: isWeb,
    usesServerFileUrls: isWeb,
    hasMobileNav: isWeb,
    hasHostTerminal: isWeb,
  };
}
