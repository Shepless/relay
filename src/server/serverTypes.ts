import type * as http from 'node:http';
import type { Theme } from '../shared/contracts/webviewProtocol';
import type { NotificationEvent } from '../shared/notifications';
import type { AccessVerifier } from './cfAccess';
import type { EngineSupervisor } from './engineSupervisor';
import type { PreviewTarget } from './previewProxy';
import type { ClientSession } from './serverUpgrade';
import type { WebPushManager } from './webPush';
import type { WsConnection } from './ws';

/** The mutable state `startRelayServer` shares between its HTTP, WebSocket and engine hooks. */
export interface ServerState {
  actualPort: number;
  currentTheme: Theme;
  updateInProgress: boolean;
  lastUpdateDigest: string | null;
  pendingUpdaterCheck: Promise<Record<string, unknown> | null> | null;
  nextClientSeq: number;
  clients: Set<ClientSession>;
}

/** Where a request for a preview goes: proxied, redirected to the preview host, or refused. */
export type PreviewRoute =
  | { kind: 'proxy'; target: PreviewTarget | null; forwardPath: string; isolatedOrigin: boolean }
  | { kind: 'redirect'; location: string; projectId: string }
  | { kind: 'forbidden'; reason: string };

/** What the connection upgrade and the client sessions it opens need from the server. */
export interface UpgradeContext {
  state: ServerState;
  auth: AccessVerifier;
  supervisor: EngineSupervisor;
  version: string;
  assetTag: string;
  homeDir: string;
  serverLogRing: string[];
  withRelayHome: <T>(fn: () => T) => T;
  resolvePreviewRoute: (req: http.IncomingMessage) => PreviewRoute | null;
  handleNoEngineMain: (ws: WsConnection, data: unknown) => void;
  broadcastProjects: () => void;
}

/** What a notification needs: the shared state for open clients, Relay's home for the preferences, and Web Push. */
export interface NotifyContext {
  state: ServerState;
  homeDir: string;
  webPush: WebPushManager;
}

/** What the talk with the `relay-updater` sidecar needs. */
export interface UpdaterContext extends NotifyContext {
  updaterBase: string;
  updaterToken: string;
  doFetch: typeof fetch;
}

/** A notification the server sends to every open client and Web Push subscription. */
export interface NotificationPayload {
  title: string;
  body: string;
  tag: string;
  url: string;
  event?: NotificationEvent;
}
