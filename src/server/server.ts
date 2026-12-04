import { randomBytes } from 'node:crypto';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { parse as parseJsonc } from 'jsonc-parser';
import { withSetting } from '../app/engine/jsonc';
import { readNotificationPrefs } from '../app/engine/settings';
import { listProjects, projectHome, projectId, type ProjectEntry } from '../app/projectList';
import { modelTiersOf, modelTierWrites, THEMES, type Theme } from '../shared/contracts/webviewProtocol';
import { DEFAULT_AGENTS, type SettingKey } from '../shared/settings';
import { normalizeNotificationPrefs, shouldNotify, type NotificationEvent } from '../shared/notifications';
import { relayDir } from '../utils/RelayHome';
import { fallbacksProblem } from '../plan/leadActions';
import { handleApiRoute } from './apiRoutes';
import { createCfAccessVerifier, createNoAuthVerifier, isLoopbackHost, type AccessVerifier } from './cfAccess';
import { EngineSupervisor, GLOBAL_ENGINE_ID, type ManagedEngine } from './engineSupervisor';
import { computeAssetTag, handleStaticAssetRoute, readStartingTheme, readVersion, writeJson } from './httpAssets';
import { startMdnsAdvertiser } from './mdns';
import { matchPreviewPath, proxyPreviewHttp, proxyPreviewUpgrade, readProjectPreviewUrl, type PreviewTarget } from './previewProxy';
import { resolveProjectsRoot, readTailLines } from './projectsFs';
import { checkCliAuthHealth, listColdBackups, pruneDockerBuildCache } from './serverOps';
import { UploadManager } from './uploads';
import { createWebPushManager } from './webPush';
import { upgradeWebSocket, type WsConnection } from './ws';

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

interface ClientSession {
  id: string;
  ws: WsConnection;
  shown: string; // projectId or 'all'
  mainProjectId: string | null;
  mainPortId: string | null;
  extraPorts: Map<string, string>; // projectId -> portId
  logSub?: {
    source: 'server' | 'project';
    file?: string;
    lastSize: number;
    timer?: ReturnType<typeof setInterval>;
  };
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
  const clients = new Set<ClientSession>();
  const rawLog =
    options.log ??
    ((level, message, facts) => console[level === 'warn' ? 'warn' : 'log'](`[relay-server] ${message}`, facts ? JSON.stringify(facts) : ''));
  const log = (level: 'info' | 'warn', message: string, facts?: Record<string, unknown>) => {
    const line = `${new Date().toISOString()} [${level}] ${message}${facts ? ` ${JSON.stringify(facts)}` : ''}`;
    serverLogRing.push(line);
    if (serverLogRing.length > SERVER_LOG_CAP) {
      serverLogRing.splice(0, serverLogRing.length - SERVER_LOG_CAP);
    }
    for (const client of clients) {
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
  const homeDir = options.relayHome ?? relayDir();
  const withRelayHome = <T>(fn: () => T): T => {
    if (!options.relayHome || process.env.RELAY_HOME === options.relayHome) {
      return fn();
    }
    const prev = process.env.RELAY_HOME;
    process.env.RELAY_HOME = options.relayHome;
    try {
      return fn();
    } finally {
      if (prev === undefined) {
        delete process.env.RELAY_HOME;
      } else {
        process.env.RELAY_HOME = prev;
      }
    }
  };
  const projectsRoot = () => resolveProjectsRoot(options.projectsRoot);

  const readHomeSettings = (): Record<string, unknown> => {
    try {
      const parsed = parseJsonc(fs.readFileSync(path.join(homeDir, 'settings.json'), 'utf8')) as unknown;
      return parsed && typeof parsed === 'object' && !Array.isArray(parsed) ? (parsed as Record<string, unknown>) : {};
    } catch {
      return {};
    }
  };

  /** JSONC-preserving atomic update to `<homeDir>/settings.json` (same format as `SettingsFiles`). */
  const writeHomeSetting = (key: string, value: unknown): void => {
    const file = path.join(homeDir, 'settings.json');
    fs.mkdirSync(homeDir, { recursive: true });
    const existing = fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : '';
    const updated = withSetting(existing, key, value);
    const tmp = `${file}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
    try {
      fs.writeFileSync(tmp, updated);
      fs.renameSync(tmp, file);
    } catch (err) {
      try {
        fs.rmSync(tmp, { force: true });
      } catch {
        // ignore cleanup failure
      }
      throw err;
    }
  };

  let actualPort = requestedPort;
  let currentTheme: Theme = readStartingTheme(homeDir);
  let closePromise: Promise<void> | null = null;
  let updateInProgress = false;
  let nextClientSeq = 1;

  const doFetch = options.fetchImpl ?? fetch;
  const updaterBase = options.updaterUrl?.trim().replace(/\/+$/, '') || '';
  const updaterToken = options.updaterToken?.trim() || '';
  let updaterPort = 0;
  if (updaterBase) {
    try {
      const parsedUpdater = new URL(updaterBase);
      updaterPort = Number(parsedUpdater.port) || (parsedUpdater.protocol === 'https:' ? 443 : 80);
    } catch {
      updaterPort = 0;
    }
  }
  const vapidSubject =
    options.vapidSubject?.trim() ||
    (options.cfAllowedEmails?.[0] ? `mailto:${options.cfAllowedEmails[0]}` : undefined) ||
    (options.cfTeamDomain ? `https://${options.cfTeamDomain.replace(/^https?:\/\//i, '').replace(/\/+$/, '')}` : undefined) ||
    'https://relay.example.com';
  const webPush = createWebPushManager(homeDir, { subject: vapidSubject, fetchImpl: doFetch });

  const updateDigestFile = path.join(homeDir, 'last-update-digest');
  const readLastUpdateDigest = (): string | null => {
    try {
      const value = fs.readFileSync(updateDigestFile, 'utf8').trim();
      return value || null;
    } catch {
      return null;
    }
  };
  const writeLastUpdateDigest = (digest: string): void => {
    try {
      fs.mkdirSync(homeDir, { recursive: true });
      const tmp = `${updateDigestFile}.${process.pid}.${randomBytes(6).toString('hex')}.tmp`;
      fs.writeFileSync(tmp, `${digest}\n`);
      fs.renameSync(tmp, updateDigestFile);
    } catch {
      // ignore persistence failure
    }
  };

  let lastUpdateDigest: string | null = readLastUpdateDigest();
  let pendingUpdaterCheck: Promise<Record<string, unknown> | null> | null = null;

  const dispatchNotification = (payload: {
    title: string;
    body: string;
    tag: string;
    url: string;
    event?: NotificationEvent;
  }): boolean => {
    if (!payload.event) {
      return false;
    }
    const { notify, notifyEvents } = readNotificationPrefs(readHomeSettings());
    if (!shouldNotify(notify, notifyEvents, payload.event)) {
      return false;
    }
    void webPush.sendAll({
      title: payload.title,
      body: payload.body,
      url: payload.url,
      tag: payload.tag,
    });
    for (const client of clients) {
      if (!client.ws.closed) {
        client.ws.sendJson({
          ch: 'shell',
          type: 'notify',
          title: payload.title,
          body: payload.body,
          tag: payload.tag,
          url: payload.url,
          event: payload.event,
        });
      }
    }
    return true;
  };

  const checkUpdaterStatus = async (): Promise<Record<string, unknown> | null> => {
    if (!updaterBase) {
      return null;
    }
    if (pendingUpdaterCheck) {
      return pendingUpdaterCheck;
    }
    pendingUpdaterCheck = (async () => {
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
        if (digest && digest !== lastUpdateDigest) {
          lastUpdateDigest = digest;
          writeLastUpdateDigest(digest);
          const latestTag =
            typeof updater.latestTag === 'string' && updater.latestTag.trim() ? updater.latestTag.trim() : null;
          dispatchNotification({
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
      pendingUpdaterCheck = null;
    });
    return pendingUpdaterCheck;
  };

  const broadcastProjects = () => {
    for (const client of clients) {
      if (!client.ws.closed) {
        client.ws.sendJson({ ch: 'projects', value: supervisor.projectsSnapshot(client.shown) });
      }
    }
  };

  const attachClientMain = (client: ClientSession, projectIdTarget: string | null) => {
    if (client.mainProjectId && client.mainPortId) {
      supervisor.closeVirtualPort(supervisor.engines.get(client.mainProjectId), client.mainPortId);
    }
    client.mainProjectId = projectIdTarget;
    client.mainPortId = null;
    if (!projectIdTarget) {
      return;
    }
    const engine = supervisor.engines.get(projectIdTarget);
    if (!engine) {
      return;
    }
    if (projectIdTarget !== GLOBAL_ENGINE_ID) {
      const listed = withRelayHome(() => listProjects());
      if (!supervisor.activePreviewProjectId || !listed.some((p) => p.id === supervisor.activePreviewProjectId)) {
        supervisor.activePreviewProjectId = projectIdTarget;
      }
    }
    client.mainPortId = supervisor.openVirtualPort(engine, (data) => {
      if (!client.ws.closed) {
        client.ws.sendJson({ ch: 'main', data });
      }
    });
  };

  const supervisor = new EngineSupervisor({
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
    hooks: {
      onProjectsChanged: broadcastProjects,
      onThemeChanged: (theme) => {
        currentTheme = theme;
        for (const client of clients) {
          if (!client.ws.closed) {
            client.ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
          }
        }
      },
      onOpenUrl: (engineKey, url) => {
        for (const client of clients) {
          if (!client.ws.closed && client.mainProjectId === engineKey) {
            client.ws.sendJson({ ch: 'shell', type: 'openUrl', url });
          }
        }
      },
      onNotify: (payload) => {
        dispatchNotification(payload);
      },
      onEngineRestarted: (engineKey, restarted: ManagedEngine) => {
        for (const client of clients) {
          let reattached = false;
          if (client.mainProjectId === engineKey) {
            client.mainPortId = supervisor.openVirtualPort(restarted, (data) => {
              if (!client.ws.closed) {
                client.ws.sendJson({ ch: 'main', data });
              }
            });
            reattached = true;
          }
          if (restarted.entry && client.extraPorts.has(restarted.entry.id)) {
            const pid = supervisor.openVirtualPort(restarted, (data) => {
              if (!client.ws.closed) {
                client.ws.sendJson({ ch: 'port', projectId: restarted.entry!.id, data });
              }
            });
            if (pid) {
              client.extraPorts.set(restarted.entry.id, pid);
              reattached = true;
            }
          }
          if (reattached && !client.ws.closed) {
            client.ws.sendJson({ ch: 'shell', type: 'resubscribe', ...(restarted.entry ? { projectId: restarted.entry.id } : {}) });
          }
        }
      },
      onProjectAdded: (entry) => {
        for (const client of clients) {
          if (!client.mainPortId || client.mainProjectId === GLOBAL_ENGINE_ID) {
            attachClientMain(client, entry.id);
          }
        }
      },
      onProjectRemoved: (removedId, nextProjectId, nextUrl) => {
        const fallbackEngine = nextProjectId ?? (supervisor.engines.has(GLOBAL_ENGINE_ID) ? GLOBAL_ENGINE_ID : null);
        for (const client of clients) {
          client.extraPorts.delete(removedId);
          const wasViewingRemoved = client.shown === removedId;
          if (client.mainProjectId === removedId) {
            client.mainPortId = null;
            client.mainProjectId = null;
            if (wasViewingRemoved) {
              client.shown = nextProjectId ?? 'all';
            }
            if (fallbackEngine) {
              attachClientMain(client, fallbackEngine);
            }
          }
          if (!client.ws.closed) {
            if (wasViewingRemoved) {
              // Navigate clients that were on `/p/<removedId>` cleanly to `/p/<next>` or `/all` (matching Electron reloadWindows)
              client.ws.sendJson({ ch: 'shell', type: 'navigate', url: nextUrl });
            } else if (fallbackEngine === GLOBAL_ENGINE_ID && client.mainProjectId === GLOBAL_ENGINE_ID) {
              client.ws.sendJson({ ch: 'shell', type: 'resubscribe' });
            }
          }
        }
      },
      onSharedTeamChanged: (sourceEngineKey) => {
        for (const client of clients) {
          if (!client.ws.closed && client.mainProjectId !== sourceEngineKey && !client.mainPortId) {
            client.ws.sendJson({ ch: 'main', data: { type: 'topic', topic: 'team' } });
          }
        }
      },
      hasActiveClients: () => clients.size > 0,
      clientCount: () => clients.size,
    },
  });

  supervisor.startInitial();

  /** Minimal server-side fallback for `ch: 'main'` only when `spawnEngines: false` or before the global engine boots. */
  const handleNoEngineMain = (ws: WsConnection, data: unknown) => {
    if (!data || typeof data !== 'object') {
      return;
    }
    const msgType = (data as { type?: unknown }).type;
    if (msgType === 'watch') {
      const view = (data as { view?: unknown }).view;
      if (view === 'subs' && !ws.closed) {
        ws.sendJson({ ch: 'main', data: { type: 'view', view: 'subs', version: 1, value: [] } });
      }
      return;
    }
    if (msgType !== 'request') {
      return;
    }
    const req = data as { id?: unknown; name?: unknown; params?: Record<string, unknown> };
    if (typeof req.id !== 'number' || typeof req.name !== 'string') {
      return;
    }
    const send = (response: unknown) => {
      if (!ws.closed) {
        ws.sendJson({ ch: 'main', data: { type: 'response', id: req.id, response } });
      }
    };
    const params = req.params && typeof req.params === 'object' ? req.params : {};
    if (req.name === 'host.theme.get') {
      send({ ok: true, value: { theme: currentTheme } });
      return;
    }
    if (req.name === 'host.theme.set') {
      const chosen = params.theme;
      if (typeof chosen === 'string' && (THEMES as readonly string[]).includes(chosen)) {
        currentTheme = chosen as Theme;
        try {
          writeHomeSetting('theme', currentTheme);
        } catch {
          // ignore write error
        }
        for (const client of clients) {
          if (!client.ws.closed) {
            client.ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
          }
        }
      }
      send({ ok: true, value: {} });
      return;
    }
    if (req.name === 'host.app.get') {
      const raw = readHomeSettings();
      const { notify, notifyEvents } = readNotificationPrefs(raw);
      send({ ok: true, value: { startAtLogin: raw.startAtLogin !== false, notify, notifyEvents } });
      return;
    }
    if (req.name === 'host.app.set') {
      for (const key of ['startAtLogin', 'notify'] as const) {
        if (typeof params[key] === 'boolean') {
          try {
            writeHomeSetting(key, params[key]);
          } catch {
            // ignore write error
          }
        }
      }
      if (params.notifyEvents && typeof params.notifyEvents === 'object' && !Array.isArray(params.notifyEvents)) {
        try {
          const current = readNotificationPrefs(readHomeSettings()).notifyEvents;
          writeHomeSetting('notifyEvents', normalizeNotificationPrefs(params.notifyEvents, current));
        } catch {
          // ignore write error
        }
      }
      send({ ok: true, value: { problem: null } });
      return;
    }
    // Global Settings › Model tiers, before an engine answers them: Relay's own settings file, read and checked by the same rules
    if (req.name === 'host.tiers.get') {
      const raw = readHomeSettings();
      send({ ok: true, value: modelTiersOf((key: SettingKey) => raw[key]) });
      return;
    }
    if (req.name === 'host.tiers.set') {
      const agents = readHomeSettings().agents;
      const runners = Object.keys(agents && typeof agents === 'object' && !Array.isArray(agents) ? agents : DEFAULT_AGENTS);
      const checked = modelTierWrites(params, (entries) => fallbacksProblem(entries, runners));
      if ('problem' in checked) {
        send({ ok: true, value: { problem: checked.problem } });
        return;
      }
      try {
        for (const [key, value] of checked.writes) {
          writeHomeSetting(key, value);
        }
      } catch (error) {
        send({ ok: true, value: { problem: `The model tiers could not be saved: ${error instanceof Error ? error.message : String(error)}` } });
        return;
      }
      send({ ok: true, value: { problem: null } });
      return;
    }
    if (req.name === 'host.window.get') {
      send({ ok: true, value: { show: null, showFile: null } });
      return;
    }
    if (req.name === 'host.window.full') {
      send({ ok: true, value: { problem: null } });
      return;
    }
    if (req.name === 'host.subs.get') {
      send({ ok: true, value: [] });
      return;
    }
    if (req.name === 'host.subs.add') {
      send({ ok: true, value: { problem: 'Global AI tools engine is still starting — try again in a second.' } });
      return;
    }
    send({ ok: false, error: { code: 'not_found', issues: ['Add a project on Home first.'] } });
  };

  const resolvePreviewTarget = (explicitProjectId?: string): PreviewTarget | null => {
    const listed = withRelayHome(() => listProjects());
    const id = explicitProjectId ?? supervisor.activePreviewProjectId ?? listed[0]?.id;
    const entry = listed.find((one) => one.id === id) ?? listed[0];
    if (!entry) {
      return null;
    }
    const url = readProjectPreviewUrl(entry.id, homeDir);
    return url ? { projectId: entry.id, projectName: entry.name, url } : null;
  };

  const resolvePreviewRoute = (
    req: http.IncomingMessage,
  ):
    | { kind: 'proxy'; target: PreviewTarget | null; forwardPath: string; isolatedOrigin: boolean }
    | { kind: 'redirect'; location: string; projectId: string }
    | { kind: 'forbidden'; reason: string }
    | null => {
    const reqHost = String(req.headers.host ?? '')
      .split(':')[0]
      .toLowerCase();
    if (previewHost && reqHost === previewHost) {
      return { kind: 'proxy', target: resolvePreviewTarget(), forwardPath: req.url ?? '/', isolatedOrigin: true };
    }
    const matched = matchPreviewPath(req.url ?? '/');
    if (matched) {
      if (previewHost) {
        return { kind: 'redirect', location: `https://${previewHost}${matched.strippedPath}`, projectId: matched.projectId };
      }
      if (!isLoopbackHost(host)) {
        return {
          kind: 'forbidden',
          reason: 'Path-based /preview/ is disabled without RELAY_PREVIEW_HOST to preserve origin isolation.',
        };
      }
      return { kind: 'proxy', target: resolvePreviewTarget(matched.projectId), forwardPath: matched.strippedPath, isolatedOrigin: false };
    }
    return null;
  };

  const serverStatus = async () => {
    const updater = await checkUpdaterStatus();
    return {
      ...supervisor.health(),
      hostname: os.hostname(),
      updater,
      updateAvailable: Boolean(updater?.updateAvailable),
      latestTag: typeof updater?.latestTag === 'string' ? updater.latestTag : null,
      updateInProgress: updateInProgress || Boolean(updater?.busy),
    };
  };

  const callUpdaterPost = async (
    endpoint: '/apply' | '/restart' | '/backup',
    okFallback: string,
    failFallback: string,
  ): Promise<{ ok: boolean; status: number; message: string; rolledBack?: boolean }> => {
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
  };

  const triggerUpdaterApply = () => callUpdaterPost('/apply', 'Update applied.', 'Update failed.');
  const triggerUpdaterRestart = () => callUpdaterPost('/restart', 'Restart started.', 'Restart failed.');
  const triggerUpdaterBackup = () => callUpdaterPost('/backup', 'Cold backup completed.', 'Cold backup failed.');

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

  const apiCtx = {
    homeDir,
    projectsRoot,
    listProjects: () => withRelayHome(() => listProjects()),
    projectHome: (id: string) => withRelayHome(() => projectHome(id)),
    projectIdFor: (dir: string) => projectId(dir),
    health: () => supervisor.health(),
    serverStatus,
    serverOps,
    triggerUpdaterApply,
    triggerUpdaterRestart,
    triggerUpdaterBackup,
    pruneDockerBuildCache,
    stopProjectEngine: (id: string) => supervisor.stopProjectEngine(id),
    uploads,
    restartProjectEngine: (id: string) => supervisor.restartProjectEngine(id),
    previewStatus: () => supervisor.previewStatus(),
    selectActivePreview: (id: string) => supervisor.selectActivePreview(id),
    isUpdateInProgress: () => updateInProgress,
    setUpdateInProgress: (busy: boolean) => {
      updateInProgress = busy;
    },
    addProjectFolder: (folder: string) => supervisor.addProjectFolder(folder),
    listProjectStoreBackups: (id: string) => supervisor.listProjectStoreBackups(id),
    restoreProjectStoreBackup: (id: string, backupId: string) => supervisor.restoreProjectStoreBackup(id, backupId),
    getServerLogs: (limit: number) => serverLogRing.slice(-limit),
    webPush,
    log,
  };

  const staticCtx = {
    installRoot,
    homeDir,
    version,
    assetTag,
    getTheme: () => currentTheme,
    getActualPort: () => actualPort,
    updaterPort,
    listProjects: () => withRelayHome(() => listProjects()),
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

  httpServer.on('upgrade', (req: http.IncomingMessage, socket: Duplex, head: Buffer) => {
    socket.on('error', () => socket.destroy());
    void (async () => {
      const checked = await auth.verifyRequest(req);
      if (!checked.ok) {
        if (!socket.destroyed && socket.writable) {
          socket.write(`HTTP/1.1 ${checked.status} Unauthorized\r\nConnection: close\r\n\r\n`);
        }
        socket.destroy();
        return;
      }

      const preview = resolvePreviewRoute(req);
      if (preview) {
        if (preview.kind !== 'proxy') {
          if (!socket.destroyed && socket.writable) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          }
          socket.destroy();
          return;
        }
        proxyPreviewUpgrade(req, socket, head, preview.target, preview.forwardPath);
        return;
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname !== '/ws') {
        if (!socket.destroyed && socket.writable) {
          socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        }
        socket.destroy();
        return;
      }

      // CSWSH guard: if browser sends an Origin header, it must match our Host
      const originHeader = req.headers.origin;
      if (typeof originHeader === 'string' && originHeader.trim()) {
        let originHost = '';
        try {
          originHost = new URL(originHeader).host.toLowerCase();
        } catch {
          originHost = '';
        }
        const expectedHost = String(req.headers.host ?? '').toLowerCase();
        if (!originHost || originHost !== expectedHost) {
          if (!socket.destroyed && socket.writable) {
            socket.write('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n\r\n');
          }
          socket.destroy();
          return;
        }
      }

      const ws = upgradeWebSocket(req, socket, head);
      if (!ws) {
        return;
      }

      const listed = withRelayHome(() => listProjects());
      const queryProject = url.searchParams.get('project');
      const initialShown = queryProject === 'all' ? 'all' : listed.find((p) => p.id === queryProject)?.id ?? listed[0]?.id ?? 'all';
      const client: ClientSession = {
        id: `c-${nextClientSeq++}`,
        ws,
        shown: initialShown,
        mainProjectId: null,
        mainPortId: null,
        extraPorts: new Map(),
      };
      clients.add(client);
      const initialMainTarget = initialShown !== 'all' ? initialShown : supervisor.findFallbackEngineId();
      if (initialMainTarget) {
        attachClientMain(client, initialMainTarget);
      }
      ws.sendJson({ ch: 'shell', type: 'hello', version, assetTag });
      ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
      ws.sendJson({ ch: 'projects', value: supervisor.projectsSnapshot(client.shown) });
      supervisor.setShown(true);
      supervisor.broadcastAttended();

      ws.onMessage((text) => {
        let parsed: Record<string, unknown>;
        try {
          parsed = JSON.parse(text) as Record<string, unknown>;
        } catch {
          return;
        }
        const ch = parsed.ch;
        if (ch === 'ping') {
          ws.sendJson({ ch: 'pong', at: Date.now() });
        } else if (ch === 'main') {
          let eng = client.mainProjectId ? supervisor.engines.get(client.mainProjectId) : undefined;
          if (!eng || !client.mainPortId) {
            const fallback = supervisor.findFallbackEngineId();
            if (fallback) {
              attachClientMain(client, fallback);
              eng = client.mainProjectId ? supervisor.engines.get(client.mainProjectId) : undefined;
            }
          }
          if (!eng || !client.mainPortId) {
            handleNoEngineMain(ws, parsed.data);
            return;
          }
          supervisor.forwardWithDedupe(eng, client.mainPortId, parsed.data, (resp) => {
            if (!ws.closed) {
              ws.sendJson({ ch: 'main', data: resp });
            }
          });
        } else if (ch === 'port:open' && typeof parsed.projectId === 'string') {
          const eng = supervisor.engines.get(parsed.projectId);
          if (eng && !client.extraPorts.has(parsed.projectId)) {
            const pid = supervisor.openVirtualPort(eng, (data) => {
              if (!ws.closed) {
                ws.sendJson({ ch: 'port', projectId: parsed.projectId, data });
              }
            });
            if (pid) {
              client.extraPorts.set(parsed.projectId, pid);
            }
          }
        } else if (ch === 'port:msg' && typeof parsed.projectId === 'string') {
          const eng = supervisor.engines.get(parsed.projectId);
          const pid = client.extraPorts.get(parsed.projectId) ?? null;
          supervisor.forwardWithDedupe(eng, pid, parsed.data, (resp) => {
            if (!ws.closed) {
              ws.sendJson({ ch: 'port', projectId: parsed.projectId, data: resp });
            }
          });
        } else if (ch === 'port:close' && typeof parsed.projectId === 'string') {
          const pid = client.extraPorts.get(parsed.projectId) ?? null;
          client.extraPorts.delete(parsed.projectId);
          supervisor.closeVirtualPort(supervisor.engines.get(parsed.projectId), pid);
        } else if (ch === 'projects:switch' && typeof parsed.to === 'string') {
          const listedNow = withRelayHome(() => listProjects());
          const to = parsed.to === 'all' ? 'all' : listedNow.find((p) => p.id === parsed.to)?.id ?? listedNow[0]?.id ?? 'all';
          client.shown = to;
          attachClientMain(client, to === 'all' ? supervisor.findFallbackEngineId() : to);
          ws.sendJson({ ch: 'projects', value: supervisor.projectsSnapshot(client.shown) });
        } else if (ch === 'projects:add' && typeof parsed.folder === 'string') {
          const added = supervisor.addProjectFolder(parsed.folder);
          if (added.ok) {
            client.shown = added.entry.id;
            attachClientMain(client, added.entry.id);
            broadcastProjects();
            ws.sendJson({ ch: 'shell', type: 'navigate', url: `/p/${encodeURIComponent(added.entry.id)}` });
          } else {
            ws.sendJson({ ch: 'shell', type: 'say', text: added.problem });
          }
        } else if (ch === 'logs:sub') {
          if (client.logSub?.timer) {
            clearInterval(client.logSub.timer);
          }
          const source = parsed.source === 'project' ? 'project' : 'server';
          const reqLines = typeof parsed.lines === 'number' && Number.isFinite(parsed.lines) ? Math.max(10, Math.min(500, Math.floor(parsed.lines))) : 250;
          if (source === 'server') {
            client.logSub = { source: 'server', lastSize: 0 };
            ws.sendJson({ ch: 'logs', kind: 'snapshot', lines: serverLogRing.slice(-reqLines) });
          } else {
            const listedNow = withRelayHome(() => listProjects());
            const pid = typeof parsed.projectId === 'string' ? parsed.projectId.trim() : '';
            const target = pid ? listedNow.find((p) => p.id === pid) : listedNow[0];
            const logFile = target
              ? path.join(withRelayHome(() => projectHome(target.id)), 'relay.log')
              : path.join(homeDir, 'global', 'relay.log');
            const initial = readTailLines(logFile, reqLines);
            let lastSize = 0;
            try {
              lastSize = fs.existsSync(logFile) ? fs.statSync(logFile).size : 0;
            } catch {
              lastSize = 0;
            }
            const timer = setInterval(() => {
              if (ws.closed || client.logSub?.file !== logFile) {
                clearInterval(timer);
                return;
              }
              try {
                if (!fs.existsSync(logFile)) {
                  return;
                }
                const st = fs.statSync(logFile);
                if (st.size < lastSize) {
                  lastSize = 0;
                }
                if (st.size > lastSize) {
                  const fd = fs.openSync(logFile, 'r');
                  try {
                    const delta = Math.min(64 * 1024, st.size - lastSize);
                    const buf = Buffer.allocUnsafe(delta);
                    const n = fs.readSync(fd, buf, 0, delta, lastSize);
                    lastSize += n;
                    const appended = buf.subarray(0, n).toString('utf8').split(/\r?\n/).filter(Boolean);
                    if (appended.length) {
                      ws.sendJson({ ch: 'logs', kind: 'append', lines: appended });
                    }
                  } finally {
                    fs.closeSync(fd);
                  }
                }
              } catch {
                // ignore transient read error
              }
            }, 1500);
            timer.unref();
            client.logSub = { source: 'project', file: logFile, lastSize, timer };
            ws.sendJson({ ch: 'logs', kind: 'snapshot', lines: initial });
          }
        } else if (ch === 'logs:unsub') {
          if (client.logSub?.timer) {
            clearInterval(client.logSub.timer);
          }
          client.logSub = undefined;
        } else if (ch === 'projects:addAgain' && typeof parsed.root === 'string') {
          const added = supervisor.addProjectFolder(parsed.root);
          if (added.ok) {
            client.shown = added.entry.id;
            attachClientMain(client, added.entry.id);
            broadcastProjects();
            ws.sendJson({ ch: 'shell', type: 'navigate', url: `/p/${encodeURIComponent(added.entry.id)}` });
          }
        }
      });

      ws.onClose(() => {
        if (client.logSub?.timer) {
          clearInterval(client.logSub.timer);
        }
        client.logSub = undefined;
        clients.delete(client);
        attachClientMain(client, null);
        for (const [pid, vpid] of client.extraPorts) {
          supervisor.closeVirtualPort(supervisor.engines.get(pid), vpid);
        }
        client.extraPorts.clear();
        if (clients.size === 0) {
          supervisor.setShown(false);
        }
        supervisor.broadcastAttended();
      });
    })().catch(() => {
      socket.destroy();
    });
  });

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  const mdns = process.env.RELAY_MDNS === '1' ? startMdnsAdvertiser({ port: actualPort, version }) : null;
  log('info', 'listening', { host, port: actualPort, projects: withRelayHome(() => listProjects()).length });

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
      for (const client of [...clients]) {
        client.ws.close(1001, 'Server shutting down');
      }
      clients.clear();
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
    port: actualPort,
    host,
    health: () => supervisor.health(),
    addProjectFolder: (folder: string) => supervisor.addProjectFolder(folder),
    close,
  };
}
