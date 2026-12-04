import type { HostCapabilities, HostKind } from './hostCapabilities';
import type { WebUpdateController } from './web/serverUpdater';

export interface HostRoute {
  projectId?: string;
  everyProject: boolean;
  open?: string;
  /** Target URL to push/replace via React Router when initiated outside Shell (e.g. `shell:navigate`). */
  url?: string;
  /** Whether React Router should replace the current entry instead of pushing. */
  replace?: boolean;
}

export interface RelayHostAdapter {
  readonly kind: HostKind;
  /** Human-readable host noun ("this Mac" on desktop, "this server" on headless relay-server). */
  readonly platformLabel: 'this Mac' | 'this server';
  readonly capabilities: HostCapabilities;
  /** True when running as the standalone Relay UI (Electron app OR web server), false inside VS Code. */
  readonly isStandaloneApp: boolean;
  /** Web server update & restart controller (present only on web server). */
  readonly webUpdater?: WebUpdateController;
  /** Subscribe to instant SPA route switches (present on web server). */
  onRouteChange?(handler: (next: HostRoute) => void): () => void;
  /** Subscribe to live WebSocket log stream (present on web server). */
  subscribeLogs?(
    opts: { source: 'server' | 'project'; projectId?: string; lines?: number },
    onChunk: (chunk: { kind: 'snapshot' | 'append'; lines: string[] }) => void,
  ): () => void;
}

let registered: RelayHostAdapter | null = null;

function detectKind(): HostKind {
  if (typeof document !== 'undefined' && document.documentElement.dataset.relayWeb === '1') {
    return 'web';
  }
  if (typeof window !== 'undefined' && typeof (window as unknown as { acquireVsCodeApi?: unknown }).acquireVsCodeApi === 'function') {
    return 'vscode';
  }
  return 'electron';
}

export function buildCapabilities(kind: HostKind): HostCapabilities {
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

/** Registers the active host adapter (called once at boot by `installWebClient` or Electron remote preload). */
export function registerHostAdapter(adapter: RelayHostAdapter | null): void {
  registered = adapter;
}

/** Single source of truth for host capabilities, platform copy, and transport-level extensions. */
export function hostAdapter(): RelayHostAdapter {
  if (registered) {
    return registered;
  }
  const kind = detectKind();
  const isWeb = kind === 'web';
  const hasRelayApp = typeof window !== 'undefined' && Boolean((window as unknown as { relayApp?: unknown }).relayApp);
  return {
    kind,
    platformLabel: isWeb ? 'this server' : 'this Mac',
    capabilities: buildCapabilities(kind),
    isStandaloneApp: isWeb || (kind === 'electron' && hasRelayApp),
  };
}
