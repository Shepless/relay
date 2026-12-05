import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { listProjects, projectHome, type ProjectEntry } from '../app/projectList';
import { relayDir } from '../utils/RelayHome';
import { handleApiRoute } from './apiRoutes';
import { createCfAccessVerifier, createNoAuthVerifier, isLoopbackHost, type AccessVerifier } from './cfAccess';
import { EngineSupervisor } from './engineSupervisor';
import { computeAssetTag, handleStaticAssetRoute, readStartingTheme, readVersion, writeJson } from './httpAssets';
import { startMdnsAdvertiser } from './mdns';
import { proxyPreviewHttp } from './previewProxy';
import { resolveProjectsRoot } from './projectsFs';
import { handleNoEngineMain as handleNoEngineMainFor, readHomeSettings as readHomeSettingsAt, withRelayHome as withRelayHomeAt } from './serverNoEngine';
import { dispatchNotification as dispatchNotificationFor } from './serverNotify';
import { checkCliAuthHealth, listColdBackups } from './serverOps';
import { apiContext, resolvePreviewRoute as resolvePreviewRouteFor, staticContext, supervisorHooks } from './serverSupervisor';
import type { NotificationPayload, NotifyContext, PreviewRoute, ServerState, ServerWiring, UpdaterContext, UpgradeContext } from './serverTypes';
import { checkUpdaterStatus as checkUpdaterStatusFor, readLastUpdateDigest, updaterSetup } from './serverUpdater';
import { handleUpgrade, type ClientSession } from './serverUpgrade';
import { UploadManager } from './uploads';
import { createWebPushManager } from './webPush';
import type { WsConnection } from './ws';

const SERVER_LOG_CAP = 500;

export interface RelayServerOptions {
  /** Bind host (default `127.0.0.1`). Non-loopback binds require Cloudflare Access auth unless `allowInsecureBind` is set. */
  host?: string;
  /** Bind port (default `4170`; `0` picks an ephemeral port for tests). */
  port?: number;
  /** Install root containing `dist/app/`, `dist/app-engine.js`, `resources/`, and `package.json`. */
  installRoot: string;
  /** Optional override for the forked engine script (defaults to `<installRoot>/dist/app-engine.js`). */
  engineEntry?: string;
  /** Optional custom verifier (defaults to Cloudflare Access if configured, else loopback no-auth). */
  auth?: AccessVerifier;
  /** Cloudflare Zero Trust team domain (e.g. `myteam.cloudflareaccess.com`). */
  cfTeamDomain?: string;
  /** Cloudflare Access AUD tag. */
  cfAudience?: string;
  /** Optional email allowlist. */
  cfAllowedEmails?: string[];
  /** Optional dedicated preview hostname on the same port (e.g. `preview.yourdomain.com`). */
  previewHost?: string;
  /** Explicit escape hatch for unauthenticated non-loopback binds (never recommended in prod). */
  allowInsecureBind?: boolean;
  /** Optional RELAY_HOME override passed to forked engines. */
  relayHome?: string;
  /** Optional root directory for the Add Project folder browser and GitHub clones (defaults to `~/Development`). */
  projectsRoot?: string;
  /** Optional URL of the co-located `relay-updater` sidecar (e.g. `http://127.0.0.1:4179`). */
  updaterUrl?: string;
  /** Optional shared secret sent as `X-Updater-Token` on `POST ${updaterUrl}/apply`. */
  updaterToken?: string;
  /** Optional polling interval in ms for `updaterUrl` `/status` checks (defaults to 5 minutes; `0` disables background polling). */
  updaterPollMs?: number;
  /** Optional VAPID `sub` contact URL/email for Web Push (e.g. `mailto:you@example.com` or `https://relay.example.com`). */
  vapidSubject?: string;
  /** Optional custom fetch implementation (for tests). */
  fetchImpl?: typeof fetch;
  /** When false, engines are not spawned (useful for pure HTTP/WS unit tests). */
  spawnEngines?: boolean;
  /** Optional logger. */
  log?: (level: 'info' | 'warn', message: string, facts?: Record<string, unknown>) => void;
}

export interface RelayServer {
  readonly server: http.Server;
  readonly port: number;
  readonly host: string;
  /** Returns current health snapshot (also served at `/api/health`). */
  health(): Record<string, unknown>;
  /** Registers and starts a project by folder path. */
  addProjectFolder(folder: string): { ok: true; entry: ProjectEntry } | { ok: false; problem: string };
  /** Shuts down all forked engines, WebSockets, and the HTTP server cleanly. */
  close(): Promise<void>;
}

/**
 * Starts headless `relay-server`: composes Cloudflare Access auth, `EngineSupervisor`,
 * WebSocket multiplexing, HTTP API routes, static/PWA assets, and dev preview proxy on one port.
 */
export async function startRelayServer(options: RelayServerOptions): Promise<RelayServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4170;
  const installRoot = path.resolve(options.installRoot);
  const engineEntry = options.engineEntry ?? path.join(installRoot, 'dist', 'app-engine.js');
  const version = readVersion(installRoot);
  const assetTag = computeAssetTag(installRoot, version);
  const previewHost = options.previewHost?.trim().toLowerCase() || '';
  const spawnEngines = options.spawnEngines !== false;

  const serverLogRing: string[] = [];
  const homeDir = options.relayHome ?? relayDir();
  const state: ServerState = {
    actualPort: requestedPort,
    currentTheme: readStartingTheme(homeDir),
    updateInProgress: false,
    lastUpdateDigest: null,
    pendingUpdaterCheck: null,
    nextClientSeq: 1,
    clients: new Set<ClientSession>(),
  };
  const rawLog =
    options.log ??
    ((level, message, facts) => console[level === 'warn' ? 'warn' : 'log'](`[relay-server] ${message}`, facts ? JSON.stringify(facts) : ''));
  const log = (level: 'info' | 'warn', message: string, facts?: Record<string, unknown>) => {
    const line = `${new Date().toISOString()} [${level}] ${message}${facts ? ` ${JSON.stringify(facts)}` : ''}`;
    serverLogRing.push(line);
    if (serverLogRing.length > SERVER_LOG_CAP) {
      serverLogRing.splice(0, serverLogRing.length - SERVER_LOG_CAP);
    }
    for (const client of state.clients) {
      if (!client.ws.closed && client.logSub?.source === 'server') {
        client.ws.sendJson({ ch: 'logs', kind: 'append', lines: [line] });
      }
    }
    rawLog(level, message, facts);
  };

  let auth: AccessVerifier;
  if (options.auth) {
    auth = options.auth;
  } else if (options.cfTeamDomain && options.cfAudience) {
    auth = createCfAccessVerifier({
      teamDomain: options.cfTeamDomain,
      audience: options.cfAudience,
      allowedEmails: options.cfAllowedEmails,
    });
  } else if (isLoopbackHost(host) || options.allowInsecureBind) {
    if (!isLoopbackHost(host)) {
      log('warn', 'starting without Cloudflare Access auth on non-loopback host (allowInsecureBind=true)', { host });
    }
    auth = createNoAuthVerifier();
  } else {
    throw new Error(`Refusing to bind ${host} without Cloudflare Access (set RELAY_CF_TEAM_DOMAIN & RELAY_CF_AUDIENCE, or bind 127.0.0.1).`);
  }

  const startedAt = Date.now();
  const withRelayHome = <T>(fn: () => T): T => withRelayHomeAt(options.relayHome, fn);
  const projectsRoot = () => resolveProjectsRoot(options.projectsRoot);

  const readHomeSettings = (): Record<string, unknown> => readHomeSettingsAt(homeDir);

  let closePromise: Promise<void> | null = null;

  const doFetch = options.fetchImpl ?? fetch;
  const { updaterBase, updaterToken, updaterPort } = updaterSetup(options.updaterUrl, options.updaterToken);
  const vapidSubject =
    options.vapidSubject?.trim() ||
    (options.cfAllowedEmails?.[0] ? `mailto:${options.cfAllowedEmails[0]}` : undefined) ||
    (options.cfTeamDomain ? `https://${options.cfTeamDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}` : undefined) ||
    'https://relay.example.com';
  const webPush = createWebPushManager(homeDir, { subject: vapidSubject, fetchImpl: doFetch });
  const notifyCtx: NotifyContext = { state, homeDir, webPush };

  state.lastUpdateDigest = readLastUpdateDigest(homeDir);

  const dispatchNotification = (payload: NotificationPayload): boolean => dispatchNotificationFor(notifyCtx, payload);
  const updaterCtx: UpdaterContext = { ...notifyCtx, updaterBase, updaterToken, doFetch };

  const checkUpdaterStatus = () => checkUpdaterStatusFor(updaterCtx);

  const broadcastProjects = () => {
    for (const client of state.clients) {
      if (!client.ws.closed) {
        client.ws.sendJson({ ch: 'projects', value: supervisor.projectsSnapshot(client.shown) });
      }
    }
  };

  const supervisor: EngineSupervisor = new EngineSupervisor({
    installRoot,
    engineEntry,
    homeDir,
    relayHomeOverride: options.relayHome,
    version,
    previewHost,
    spawnEngines,
    startedAt,
    withRelayHome,
    readHomeSettings,
    log,
    hooks: supervisorHooks({
      state,
      dispatchNotification,
      broadcastProjects,
      supervisor: () => supervisor,
      upgradeCtx: () => upgradeCtx,
    }),
  });

  supervisor.startInitial();

  const handleNoEngineMain = (ws: WsConnection, data: unknown) => handleNoEngineMainFor({ state, homeDir }, ws, data);

  const serverOps = async (forceCli = false) => ({
    ok: true,
    engines: supervisor.engineStats(),
    coldBackups: listColdBackups(['/mnt/cold/relay-backups', path.join(homeDir, 'backups')]),
    cliHealth: await checkCliAuthHealth(os.homedir(), forceCli),
  });

  const uploads = new UploadManager({
    resolveProjectHome: (id) => {
      const entry = withRelayHome(() => listProjects()).find((p) => p.id === id);
      return entry ? withRelayHome(() => projectHome(entry.id)) : null;
    },
    listProjectHomes: () => withRelayHome(() => listProjects().map((p) => projectHome(p.id))),
    log,
  });
  uploads.startSweeper();

  const wiring: ServerWiring = {
    state,
    supervisor,
    host,
    previewHost,
    installRoot,
    homeDir,
    version,
    assetTag,
    updaterPort,
    updaterCtx,
    serverLogRing,
    withRelayHome,
    projectsRoot,
    serverOps,
    uploads,
    webPush,
    log,
  };
  const resolvePreviewRoute = (req: http.IncomingMessage): PreviewRoute | null => resolvePreviewRouteFor(wiring, req);
  const apiCtx = apiContext(wiring);

  const staticCtx = staticContext(wiring);

  const upgradeCtx: UpgradeContext = {
    state,
    auth,
    supervisor,
    version,
    assetTag,
    homeDir,
    serverLogRing,
    withRelayHome,
    resolvePreviewRoute,
    handleNoEngineMain,
    broadcastProjects,
  };

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      // Local loopback systemd/updater health check endpoint
      const remoteAddr = req.socket.remoteAddress ?? '';
      const fromLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      if (url.pathname === '/api/health' && fromLoopback) {
        const snapshot = supervisor.health();
        writeJson(res, snapshot.ok ? 200 : 503, snapshot);
        return;
      }

      // Every other route (including preview proxy & static assets) requires Cloudflare Access verification
      const checked = await auth.verifyRequest(req);
      if (!checked.ok) {
        writeJson(res, checked.status, { ok: false, error: checked.reason });
        return;
      }

      const preview = resolvePreviewRoute(req);
      if (preview) {
        if (preview.kind === 'redirect') {
          if (withRelayHome(() => listProjects()).some((p) => p.id === preview.projectId)) {
            supervisor.activePreviewProjectId = preview.projectId;
          }
          res.writeHead(302, { Location: preview.location, 'Cache-Control': 'no-store' });
          res.end();
          return;
        }
        if (preview.kind === 'forbidden') {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(preview.reason);
          return;
        }
        proxyPreviewHttp(req, res, preview.target, preview.forwardPath, { isolatedOrigin: preview.isolatedOrigin });
        return;
      }

      if (await handleApiRoute(req, res, url, apiCtx)) {
        return;
      }
      if (handleStaticAssetRoute(req, res, url, staticCtx)) {
        return;
      }

      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
    })().catch((error: unknown) => {
      log('warn', 'http handler error', { message: error instanceof Error ? error.message : String(error) });
      if (!res.headersSent) {
        res.writeHead(500, { 'Content-Type': 'text/plain; charset=utf-8' });
      }
      res.end('Internal server error');
    });
  });

  httpServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => handleUpgrade(upgradeCtx, req, socket, head));

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  state.actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  const mdns = process.env.RELAY_MDNS === '1' ? startMdnsAdvertiser({ port: state.actualPort, version }) : null;
  log('info', 'listening', { host, port: state.actualPort, projects: withRelayHome(() => listProjects()).length });

  const updaterPollMs =
    typeof options.updaterPollMs === 'number' && options.updaterPollMs > 0 ? options.updaterPollMs : 5 * 60_000;
  const updaterTimer =
    updaterBase && options.updaterPollMs !== 0
      ? setInterval(() => {
          void checkUpdaterStatus();
        }, updaterPollMs)
      : null;
  updaterTimer?.unref();

  const close = (): Promise<void> => {
    if (closePromise) {
      return closePromise;
    }
    closePromise = (async () => {
      if (updaterTimer) {
        clearInterval(updaterTimer);
      }
      uploads.dispose();
      mdns?.close();
      for (const client of [...state.clients]) {
        client.ws.close(1001, 'Server shutting down');
      }
      state.clients.clear();
      await supervisor.closeAll();
      await new Promise<void>((resolve) => {
        httpServer.close(() => resolve());
        httpServer.closeIdleConnections?.();
        const forceTimer = setTimeout(() => httpServer.closeAllConnections?.(), 500);
        forceTimer.unref();
      });
    })();
    return closePromise;
  };

  return {
    server: httpServer,
    port: state.actualPort,
    host,
    health: () => supervisor.health(),
    addProjectFolder: (folder: string) => supervisor.addProjectFolder(folder),
    close,
  };
}
