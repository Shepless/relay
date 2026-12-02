import { execFile, fork, type ChildProcess } from 'node:child_process';
import * as fs from 'node:fs';
import * as http from 'node:http';
import * as os from 'node:os';
import * as path from 'node:path';
import type { Duplex } from 'node:stream';
import { parse as parseJsonc } from 'jsonc-parser';
import { addProject, forgetProjectData, listProjects, projectHome, projectId, rememberRemoved, removedProjects, removeProject, type ProjectEntry } from '../app/projectList';
import { ReadingsCache } from '../app/main/readingsCache';
import { resolveRelayFile } from '../app/main/relayFile';
import { type VirtualPortEnvelope, isVirtualPortEnvelope } from '../app/engine/parentTransport';
import { freeDiskBytes } from '../runtime/core/diskGuard';
import { runsAtOnce, SlotQueue } from '../runtime/core/testSlots';
import { warmToClose, type WarmChat } from '../app/warmChats';
import { recordsRoot } from '../runtime/records';
import { THEMES, type Theme } from '../shared/contracts/webviewProtocol';
import { relayDir } from '../utils/RelayHome';
import { createCfAccessVerifier, createNoAuthVerifier, isLoopbackHost, type AccessVerifier } from './cfAccess';
import { matchPreviewPath, parseLoopbackTarget, proxyPreviewHttp, proxyPreviewUpgrade, type PreviewTarget } from './previewProxy';
import { readReleaseState, rollbackSymlink, type ReleaseState } from './selfUpdate';
import { upgradeWebSocket, type WsConnection } from './ws';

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
  /** Optional managed install root (e.g. `/opt/relay`) for self-update & rollback status/actions. */
  installBase?: string;
  /** Optional git repo root (e.g. `/home/relay/projects/relay`) used by self-update. */
  repoDir?: string;
  /** Optional hook executed on `POST /api/server/update` (defaults to spawning `<installBase>/scripts/relay-update.sh`). */
  onUpdate?: () => Promise<{ ok: boolean; message: string }>;
  /** Optional hook executed on `POST /api/server/rollback` (defaults to rolling back `<installBase>/prev` + restart). */
  onRollback?: () => Promise<{ ok: boolean; message: string }>;
  /** When false, engines are not spawned (useful for pure HTTP/WS unit tests). */
  spawnEngines?: boolean;
  /** Optional logger. */
  log?: (level: 'info' | 'warn', message: string, facts?: Record<string, unknown>) => void;
}

interface ManagedEngine {
  entry: ProjectEntry;
  child: ChildProcess;
  up: boolean;
  needs: number | null;
  kinds: Record<string, number>;
  working: number;
  problem: string | null;
  crashes: number[];
  restartTimer?: ReturnType<typeof setTimeout>;
  ports: Map<string, (data: unknown) => void>;
}

interface ClientSession {
  id: string;
  ws: WsConnection;
  shown: string; // projectId or 'all'
  mainProjectId: string | null;
  mainPortId: string | null;
  extraPorts: Map<string, string>; // projectId -> portId
}

const MIME: Record<string, string> = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'text/javascript; charset=utf-8',
  '.mjs': 'text/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.woff': 'font/woff',
  '.woff2': 'font/woff2',
  '.ttf': 'font/ttf',
  '.pdf': 'application/pdf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.txt': 'text/plain; charset=utf-8',
};

function readVersion(installRoot: string): string {
  try {
    const pkg = JSON.parse(fs.readFileSync(path.join(installRoot, 'package.json'), 'utf8')) as { version?: string };
    return pkg.version ?? '0.0.0';
  } catch {
    return '0.0.0';
  }
}

function readStartingTheme(): Theme {
  try {
    const raw = parseJsonc(fs.readFileSync(path.join(relayDir(), 'settings.json'), 'utf8')) as { 'relay.theme'?: unknown } | undefined;
    const theme = raw?.['relay.theme'];
    return typeof theme === 'string' && (THEMES as readonly string[]).includes(theme) ? (theme as Theme) : 'original';
  } catch {
    return 'original';
  }
}

/** Reads the project's declared dev product URL from its `run.json` recipe (if any). */
function readProjectPreviewUrl(projectRoot: string): string | null {
  try {
    const file = path.join(recordsRoot(projectRoot), 'run.json');
    if (!fs.existsSync(file)) {
      return null;
    }
    const recipe = JSON.parse(fs.readFileSync(file, 'utf8')) as { url?: unknown };
    return typeof recipe.url === 'string' && recipe.url.trim() ? recipe.url.trim() : null;
  } catch {
    return null;
  }
}

/** Deduplicates retried `session.send` mutations across flaky mobile reconnects (last 200 clientRequestIds). */
class RecentRequestIds {
  private readonly seen = new Set<string>();
  private readonly order: string[] = [];
  constructor(private readonly cap = 200) {}
  has(id: string): boolean {
    return this.seen.has(id);
  }
  add(id: string): void {
    if (this.seen.has(id)) {
      return;
    }
    this.seen.add(id);
    this.order.push(id);
    while (this.order.length > this.cap) {
      const oldest = this.order.shift();
      if (oldest) {
        this.seen.delete(oldest);
      }
    }
  }
}

function renderBootPage(opts: { version: string; theme: Theme; projectId?: string; everyProject?: boolean }): string {
  const boot = JSON.stringify({
    route: 'cockpit',
    popped: true,
    version: opts.version,
    ...(opts.projectId ? { projectId: opts.projectId } : {}),
    ...(opts.everyProject ? { everyProject: true } : {}),
  }).replace(/'/g, '&#39;');
  return [
    '<!doctype html>',
    `<html lang="en" data-relay-theme="${opts.theme}" data-relay-web="1">`,
    '<head>',
    '<meta charset="utf-8">',
    '<meta name="viewport" content="width=device-width,initial-scale=1,viewport-fit=cover">',
    '<meta name="theme-color" content="#12131a">',
    '<meta name="apple-mobile-web-app-capable" content="yes">',
    '<meta name="apple-mobile-web-app-status-bar-style" content="black-translucent">',
    '<title>Relay</title>',
    '<link rel="manifest" href="/manifest.json">',
    '<link rel="icon" type="image/png" href="/resources/icon.png">',
    '<link rel="apple-touch-icon" href="/resources/icon.png">',
    '<link rel="stylesheet" href="/resources/codicons/codicon.css">',
    '<link rel="stylesheet" href="/app/app.css">',
    '</head>',
    '<body>',
    `<div id="root" data-boot='${boot}'></div>`,
    '<script src="/app/app.js"></script>',
    '</body>',
    '</html>',
  ].join('\n');
}

function isInside(parentDir: string, candidate: string): boolean {
  const rel = path.relative(parentDir, candidate);
  return !!rel && !rel.startsWith('..') && !path.isAbsolute(rel);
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
 * Starts headless `relay-server`: manages one forked Node engine per project, serves Relay's UI + PWA,
 * bridges WebSocket clients, verifies Cloudflare Access JWTs, and proxies live dev product previews on one port.
 */
export async function startRelayServer(options: RelayServerOptions): Promise<RelayServer> {
  const host = options.host ?? '127.0.0.1';
  const requestedPort = options.port ?? 4170;
  const installRoot = path.resolve(options.installRoot);
  const engineEntry = options.engineEntry ?? path.join(installRoot, 'dist', 'app-engine.js');
  const version = readVersion(installRoot);
  const previewHost = options.previewHost?.trim().toLowerCase() || '';
  const spawnEngines = options.spawnEngines !== false;
  const log = options.log ?? ((level, message, facts) => console[level === 'warn' ? 'warn' : 'log'](`[relay-server] ${message}`, facts ? JSON.stringify(facts) : ''));

  // Auth setup: refuse unauthenticated non-loopback binds unless explicitly overridden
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
  let currentTheme: Theme = readStartingTheme();
  let activePreviewProjectId: string | null = listProjects()[0]?.id ?? null;
  let closing = false;
  let updateInProgress = false;
  let nextPortSeq = 1;
  let nextClientSeq = 1;

  const engines = new Map<string, ManagedEngine>();
  const clients = new Set<ClientSession>();
  const readings = new ReadingsCache();
  const recentSendIds = new RecentRequestIds(200);
  const testSlots = new SlotQueue(() => {
    try {
      const home = options.relayHome ?? relayDir();
      const raw = parseJsonc(fs.readFileSync(path.join(home, 'settings.json'), 'utf8')) as Record<string, unknown> | undefined;
      return runsAtOnce(raw?.['tests.runsAtOnce']);
    } catch {
      return runsAtOnce(undefined);
    }
  });
  const warmByEngine = new Map<ManagedEngine, WarmChat[]>();
  const slotHolders = new Map<ManagedEngine, string>();
  let slotPlaceSeq = 1;
  let readerEngine: ManagedEngine | undefined;
  let lastSaid: { at: number; text: string } | undefined;

  const safeSendEngine = (engine: ManagedEngine | undefined, message: unknown): boolean => {
    if (!engine || !engine.child.connected || engine.child.killed) {
      return false;
    }
    try {
      engine.child.send(message as Record<string, unknown>);
      return true;
    } catch {
      return false;
    }
  };

  const projectsSnapshot = (shown: string) => {
    const listed = listProjects();
    const rows = listed.map((entry) => {
      const eng = engines.get(entry.id);
      return {
        id: entry.id,
        name: entry.name,
        root: entry.root,
        up: eng?.up ?? false,
        needs: eng?.needs ?? null,
        kinds: eng?.kinds ?? {},
        working: eng?.working ?? 0,
        problem: eng?.problem ?? null,
      };
    });
    return {
      shown,
      project: shown === 'all' ? null : shown,
      projects: rows,
      removed: removedProjects(),
      ...(lastSaid && Date.now() - lastSaid.at < 30_000 ? { said: lastSaid } : {}),
    };
  };

  const broadcastProjects = () => {
    for (const client of clients) {
      if (!client.ws.closed) {
        client.ws.sendJson({ ch: 'projects', value: projectsSnapshot(client.shown) });
      }
    }
  };

  const pickReader = () => {
    if (readerEngine && engines.get(readerEngine.entry.id) === readerEngine && readerEngine.up) {
      return;
    }
    readerEngine = [...engines.values()].find((one) => one.up);
    for (const one of engines.values()) {
      safeSendEngine(one, { type: 'reader', reader: one === readerEngine });
    }
  };

  const broadcastAttended = () => {
    const anyWorking = [...engines.values()].some((one) => one.working > 0);
    const attended = clients.size > 0 || anyWorking;
    for (const one of engines.values()) {
      safeSendEngine(one, { type: 'attended', attended });
    }
  };

  const trimWarm = () => {
    const keys = new Map([...warmByEngine].map(([engine], n) => [String(n), engine]));
    const close = warmToClose(new Map([...warmByEngine].map(([, chats], n) => [String(n), chats])));
    for (const [key, ids] of close) {
      const target = keys.get(key);
      if (target && ids.length) {
        safeSendEngine(target, { type: 'closeWarm', ids });
        warmByEngine.set(target, (warmByEngine.get(target) ?? []).filter((chat) => !ids.includes(chat.id)));
      }
    }
  };

  const openVirtualPort = (engine: ManagedEngine, onData: (data: unknown) => void): string | null => {
    const portId = `vp-${nextPortSeq++}`;
    engine.ports.set(portId, onData);
    if (!safeSendEngine(engine, { __vport: 'open', portId } satisfies VirtualPortEnvelope)) {
      engine.ports.delete(portId);
      return null;
    }
    return portId;
  };

  const closeVirtualPort = (engine: ManagedEngine | undefined, portId: string | null) => {
    if (!engine || !portId) {
      return;
    }
    if (engine.ports.delete(portId)) {
      safeSendEngine(engine, { __vport: 'close', portId } satisfies VirtualPortEnvelope);
    }
  };

  const handleEngineMessage = (engine: ManagedEngine, raw: unknown) => {
    if (isVirtualPortEnvelope(raw)) {
      if (raw.__vport === 'msg') {
        engine.ports.get(raw.portId)?.(raw.data);
      }
      return;
    }
    if (!raw || typeof raw !== 'object') {
      return;
    }
    const msg = raw as Record<string, unknown>;
    if (msg.type === 'engine' && msg.state === 'up') {
      engine.up = true;
      engine.problem = null;
      pickReader();
      broadcastProjects();
      broadcastAttended();
    } else if (msg.type === 'engine' && (msg.state === 'locked' || msg.state === 'failed')) {
      engine.up = false;
      engine.problem =
        msg.state === 'locked'
          ? `Another Relay (process ${String(msg.heldBy ?? '?')}) has this project open. Quit that one first.`
          : `It stopped with: ${String(msg.message ?? 'an unknown error')}.`;
      broadcastProjects();
    } else if (msg.type === 'needs' && typeof msg.count === 'number') {
      engine.needs = msg.count;
      engine.kinds = msg.kinds && typeof msg.kinds === 'object' ? (msg.kinds as Record<string, number>) : {};
      engine.up = true;
      engine.problem = null;
      broadcastProjects();
    } else if (msg.type === 'working' && typeof msg.count === 'number') {
      engine.working = msg.count;
      broadcastProjects();
      broadcastAttended();
    } else if (msg.type === 'reading' && msg.reading && typeof msg.reading === 'object') {
      const reading = msg.reading as Parameters<ReadingsCache['record']>[0];
      readings.record(reading);
      for (const other of engines.values()) {
        if (other !== engine) {
          safeSendEngine(other, { type: 'reading', reading });
        }
      }
    } else if (msg.type === 'warm' && Array.isArray(msg.chats)) {
      const valid = (msg.chats as { id?: unknown; lastActivity?: unknown }[]).filter(
        (chat) => typeof chat.id === 'string' && typeof chat.lastActivity === 'number',
      ) as WarmChat[];
      warmByEngine.set(engine, valid);
      trimWarm();
    } else if (msg.type === 'testSlot' && typeof msg.id === 'number') {
      const id = msg.id;
      const place = slotHolders.get(engine) ?? `engine-${slotPlaceSeq++}`;
      slotHolders.set(engine, place);
      const key = `${place}:${id}`;
      if (msg.op === 'take') {
        const label = typeof msg.label === 'string' ? msg.label : engine.entry.name;
        testSlots.take(
          key,
          label,
          engine.entry.name,
          () => safeSendEngine(engine, { type: 'testSlot', id, granted: true }),
          (behind) => safeSendEngine(engine, { type: 'testSlot', id, behind }),
          place,
        );
      } else if (msg.op === 'give') {
        testSlots.give(key);
      }
    } else if (msg.type === 'prefs' && typeof msg.theme === 'string' && (THEMES as readonly string[]).includes(msg.theme)) {
      currentTheme = msg.theme as Theme;
      for (const client of clients) {
        if (!client.ws.closed) {
          client.ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
        }
      }
    } else if (msg.type === 'openExternal' && typeof msg.url === 'string') {
      // Rewrite loopback dev product URLs to the preview proxy so Mac & Phone open them seamlessly
      const parsed = parseLoopbackTarget(msg.url);
      const url = parsed
        ? previewHost
          ? `https://${previewHost}${parsed.pathname}${parsed.search}`
          : `/preview/${encodeURIComponent(engine.entry.id)}${parsed.pathname}${parsed.search}`
        : msg.url;
      activePreviewProjectId = engine.entry.id;
      for (const client of clients) {
        if (!client.ws.closed && client.mainProjectId === engine.entry.id) {
          client.ws.sendJson({ ch: 'shell', type: 'openUrl', url });
        }
      }
    } else if (msg.type === 'pickFiles' && typeof msg.id === 'number') {
      // Server mode has no native OS file picker dialog: respond with empty list cleanly
      safeSendEngine(engine, { type: 'mainAnswer', id: msg.id, value: [] });
    } else if (msg.type === 'removeProject') {
      const deleteData = msg.deleteData === true;
      const said = typeof msg.said === 'string' ? msg.said : undefined;
      if (said) {
        lastSaid = { at: Date.now(), text: said };
      }
      if (!deleteData) {
        rememberRemoved(engine.entry);
      }
      removeProject(engine.entry.id);
      if (deleteData) {
        forgetProjectData(engine.entry.id);
      }
      safeSendEngine(engine, { type: 'quit' });
      engines.delete(engine.entry.id);
      broadcastProjects();
    } else if (msg.type === 'locked') {
      engine.up = false;
      engine.problem = 'This project is already open in another Relay instance.';
      broadcastProjects();
    }
  };

  const startEngine = (entry: ProjectEntry): ManagedEngine => {
    const existing = engines.get(entry.id);
    if (existing && existing.child.connected && !existing.child.killed) {
      return existing;
    }
    const env: NodeJS.ProcessEnv = {
      ...process.env,
      RELAY_APP_PROJECT: entry.root,
      RELAY_SERVER_MODE: '1',
      ...(options.relayHome ? { RELAY_HOME: options.relayHome } : {}),
    };
    const child = fork(engineEntry, [], { env, stdio: ['ignore', 'pipe', 'pipe', 'ipc'] });
    const engine: ManagedEngine = {
      entry,
      child,
      up: true,
      needs: existing?.needs ?? null,
      kinds: existing?.kinds ?? {},
      working: 0,
      problem: null,
      crashes: existing?.crashes ?? [],
      ports: new Map(),
    };
    engines.set(entry.id, engine);

    child.on('message', (data) => handleEngineMessage(engine, data));
    child.stderr?.on('data', (chunk: Buffer) => {
      const text = chunk.toString('utf8').trim();
      if (text) {
        log('warn', `engine[${entry.name}] stderr: ${text.slice(0, 300)}`);
      }
    });
    child.on('exit', (code, signal) => {
      warmByEngine.delete(engine);
      const place = slotHolders.get(engine);
      if (place) {
        testSlots.drop(place);
        slotHolders.delete(engine);
      }
      engine.ports.clear();
      engine.up = false;
      engine.working = 0;
      if (readerEngine === engine) {
        readerEngine = undefined;
        pickReader();
      }
      if (closing || engines.get(entry.id) !== engine) {
        return;
      }
      const now = Date.now();
      engine.crashes = engine.crashes.filter((at) => now - at < 60_000);
      engine.crashes.push(now);
      if (engine.crashes.length > 3) {
        engine.problem = `The engine stopped repeatedly (exit ${code ?? signal ?? 'unknown'}).`;
        log('warn', 'engine crash-looped', { project: entry.name, code, signal });
        broadcastProjects();
        return;
      }
      log('warn', 'engine exited; restarting in 500ms', { project: entry.name, code, signal });
      engine.restartTimer = setTimeout(() => {
        if (!closing && engines.get(entry.id) === engine) {
          const restarted = startEngine(entry);
          // Re-attach any clients watching this engine
          for (const client of clients) {
            if (client.mainProjectId === entry.id) {
              client.mainPortId = openVirtualPort(restarted, (data) => {
                if (!client.ws.closed) {
                  client.ws.sendJson({ ch: 'main', data });
                }
              });
            }
          }
          broadcastProjects();
        }
      }, 500);
    });

    // Replay cached readings to the newly started engine
    for (const reading of readings.replay()) {
      safeSendEngine(engine, { type: 'reading', reading });
    }
    pickReader();
    safeSendEngine(engine, { type: 'shown', shown: clients.size > 0 });
    broadcastAttended();
    return engine;
  };

  if (spawnEngines) {
    for (const entry of listProjects()) {
      startEngine(entry);
    }
  }

  const attachClientMain = (client: ClientSession, projectIdTarget: string | null) => {
    if (client.mainProjectId && client.mainPortId) {
      closeVirtualPort(engines.get(client.mainProjectId), client.mainPortId);
    }
    client.mainProjectId = projectIdTarget;
    client.mainPortId = null;
    if (!projectIdTarget) {
      return;
    }
    const engine = engines.get(projectIdTarget);
    if (!engine) {
      return;
    }
    activePreviewProjectId = projectIdTarget;
    client.mainPortId = openVirtualPort(engine, (data) => {
      if (!client.ws.closed) {
        client.ws.sendJson({ ch: 'main', data });
      }
    });
  };

  const forwardWithDedupe = (engine: ManagedEngine | undefined, portId: string | null, data: unknown, replyOnDuplicate: (response: unknown) => void) => {
    if (!engine || !portId) {
      return;
    }
    // Deduplicate retried `session.send` requests carrying the same `clientRequestId`
    if (data && typeof data === 'object' && (data as { type?: unknown }).type === 'request' && (data as { name?: unknown }).name === 'session.send') {
      const req = data as { id?: number; params?: { clientRequestId?: unknown } };
      const clientReqId = typeof req.params?.clientRequestId === 'string' ? req.params.clientRequestId.trim() : '';
      if (clientReqId) {
        if (recentSendIds.has(clientReqId)) {
          if (typeof req.id === 'number') {
            replyOnDuplicate({ type: 'response', id: req.id, response: { ok: true, value: { deduplicated: true } } });
          }
          return;
        }
        recentSendIds.add(clientReqId);
      }
    }
    safeSendEngine(engine, { __vport: 'msg', portId, data } satisfies VirtualPortEnvelope);
  };

  const resolvePreviewTarget = (explicitProjectId?: string): PreviewTarget | null => {
    const listed = listProjects();
    const id = explicitProjectId ?? activePreviewProjectId ?? listed[0]?.id;
    const entry = listed.find((one) => one.id === id) ?? listed[0];
    if (!entry) {
      return null;
    }
    const url = readProjectPreviewUrl(entry.root);
    if (!url) {
      return null;
    }
    return { projectId: entry.id, projectName: entry.name, url };
  };

  const health = () => ({
    ok: true,
    version,
    uptimeSec: Math.floor((Date.now() - startedAt) / 1000),
    projects: listProjects().length,
    enginesUp: [...engines.values()].filter((e) => e.up).length,
    clients: clients.size,
    freeDiskBytes: freeDiskBytes(relayDir()),
    memory: {
      rss: process.memoryUsage().rss,
      freeSystem: os.freemem(),
      totalSystem: os.totalmem(),
    },
    loadAvg: os.loadavg(),
  });

  const serverStatus = () => {
    const release: ReleaseState | null = options.installBase ? readReleaseState(options.installBase) : null;
    const updateScript = options.installBase ? path.join(options.installBase, 'scripts', 'relay-update.sh') : '';
    const canUpdate = Boolean(options.onUpdate || (release?.managed && options.repoDir && fs.existsSync(updateScript)));
    const canRollback = Boolean(options.onRollback || (release?.managed && release.prev));
    return {
      ...health(),
      hostname: os.hostname(),
      release,
      updateInProgress,
      canUpdate,
      canRollback,
    };
  };

  const runServerUpdate = async (): Promise<{ ok: boolean; message: string }> => {
    if (options.onUpdate) {
      return options.onUpdate();
    }
    if (!options.installBase || !options.repoDir) {
      return { ok: false, message: 'Server self-update is not configured (RELAY_INSTALL_BASE / RELAY_REPO_DIR unset).' };
    }
    const script = path.join(options.installBase, 'scripts', 'relay-update.sh');
    if (!fs.existsSync(script)) {
      return { ok: false, message: `Missing update script at ${script}.` };
    }
    return new Promise((resolve) => {
      execFile('bash', [script, '--repo', options.repoDir!, '--base', options.installBase!], { timeout: 180_000 }, (err, stdout, stderr) => {
        if (err) {
          resolve({ ok: false, message: (stderr || stdout || err.message).trim().slice(-400) });
          return;
        }
        resolve({ ok: true, message: stdout.trim().split('\n').pop() || 'Update started.' });
      });
    });
  };

  const runServerRollback = async (): Promise<{ ok: boolean; message: string }> => {
    if (options.onRollback) {
      return options.onRollback();
    }
    if (!options.installBase) {
      return { ok: false, message: 'Server rollback is not configured (RELAY_INSTALL_BASE unset).' };
    }
    const script = path.join(options.installBase, 'scripts', 'relay-rollback.sh');
    if (fs.existsSync(script)) {
      return new Promise((resolve) => {
        execFile('bash', [script], { timeout: 60_000, env: { ...process.env, RELAY_INSTALL_BASE: options.installBase } }, (err, stdout, stderr) => {
          if (err) {
            resolve({ ok: false, message: (stderr || stdout || err.message).trim().slice(-400) });
            return;
          }
          resolve({ ok: true, message: stdout.trim().split('\n').pop() || 'Rolled back to previous release.' });
        });
      });
    }
    const swapped = rollbackSymlink(options.installBase);
    return swapped.ok ? { ok: true, message: `Restored ${swapped.restored}. Restart service to apply.` } : { ok: false, message: swapped.error };
  };

  const serveStaticFile = (res: http.ServerResponse, filePath: string) => {
    if (!fs.existsSync(filePath) || !fs.statSync(filePath).isFile()) {
      res.writeHead(404, { 'Content-Type': 'text/plain; charset=utf-8' });
      res.end('Not found');
      return;
    }
    const ext = path.extname(filePath).toLowerCase();
    res.writeHead(200, {
      'Content-Type': MIME[ext] ?? 'application/octet-stream',
      'X-Content-Type-Options': 'nosniff',
      'Cache-Control': ext === '.html' ? 'no-store' : 'public, max-age=300',
    });
    fs.createReadStream(filePath).pipe(res);
  };

  const isPreviewRequest = (req: http.IncomingMessage): { target: PreviewTarget | null; forwardPath: string } | null => {
    const rawHost = String(req.headers.host ?? '')
      .split(':')[0]
      .toLowerCase();
    const rawUrl = req.url ?? '/';
    if (previewHost && rawHost === previewHost) {
      return { target: resolvePreviewTarget(), forwardPath: rawUrl };
    }
    const matched = matchPreviewPath(rawUrl);
    if (matched) {
      return { target: resolvePreviewTarget(matched.projectId), forwardPath: matched.strippedPath };
    }
    return null;
  };

  const httpServer = http.createServer((req, res) => {
    void (async () => {
      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);

      // Local loopback systemd health check endpoint
      const remoteAddr = req.socket.remoteAddress ?? '';
      const fromLoopback = remoteAddr === '127.0.0.1' || remoteAddr === '::1' || remoteAddr === '::ffff:127.0.0.1';
      if (url.pathname === '/api/health' && fromLoopback) {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(health()));
        return;
      }

      // Every other route (including preview proxy & static assets) requires Cloudflare Access verification
      const checked = await auth.verifyRequest(req);
      if (!checked.ok) {
        res.writeHead(checked.status, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify({ ok: false, error: checked.reason }));
        return;
      }

      // Preview proxy (host-header or `/preview/<projectId>/`)
      const preview = isPreviewRequest(req);
      if (preview) {
        proxyPreviewHttp(req, res, preview.target, preview.forwardPath);
        return;
      }

      if (url.pathname === '/api/health') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(health()));
        return;
      }

      if (url.pathname === '/api/server/status' && req.method === 'GET') {
        res.writeHead(200, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
        res.end(JSON.stringify(serverStatus()));
        return;
      }

      if ((url.pathname === '/api/server/update' || url.pathname === '/api/server/rollback') && req.method === 'POST') {
        if (req.headers['x-relay-action'] !== '1') {
          res.writeHead(403, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, message: 'Missing X-Relay-Action header.' }));
          return;
        }
        if (updateInProgress) {
          res.writeHead(409, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify({ ok: false, message: 'A server update or rollback is already in progress.' }));
          return;
        }
        updateInProgress = true;
        try {
          const result = url.pathname === '/api/server/update' ? await runServerUpdate() : await runServerRollback();
          res.writeHead(result.ok ? 200 : 400, { 'Content-Type': 'application/json; charset=utf-8', 'Cache-Control': 'no-store' });
          res.end(JSON.stringify(result));
        } finally {
          updateInProgress = false;
        }
        return;
      }

      if (url.pathname === '/manifest.json') {
        res.writeHead(200, { 'Content-Type': 'application/manifest+json; charset=utf-8', 'Cache-Control': 'public, max-age=300' });
        res.end(
          JSON.stringify({
            name: 'Relay',
            short_name: 'Relay',
            start_url: '/',
            display: 'standalone',
            background_color: '#12131a',
            theme_color: '#12131a',
            icons: [{ src: '/resources/icon.png', sizes: '512x512', type: 'image/png' }],
          }),
        );
        return;
      }

      if (url.pathname.startsWith('/api/file/')) {
        const fakeUrl = `relay-file://local${url.pathname.slice('/api/file'.length)}`;
        const resolved = resolveRelayFile(fakeUrl, {
          appRoot: installRoot,
          relayHome: options.relayHome ?? relayDir(),
          projects: listProjects(),
        });
        if (!resolved.ok) {
          res.writeHead(resolved.status, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end(resolved.status === 404 ? 'Not found' : 'Forbidden');
          return;
        }
        serveStaticFile(res, resolved.file);
        return;
      }

      if (url.pathname.startsWith('/app/')) {
        const appDir = path.join(installRoot, 'dist', 'app');
        const target = path.resolve(appDir, url.pathname.slice('/app/'.length));
        if (!isInside(appDir, target)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        serveStaticFile(res, target);
        return;
      }

      if (url.pathname.startsWith('/resources/')) {
        const resDir = path.join(installRoot, 'resources');
        const target = path.resolve(resDir, url.pathname.slice('/resources/'.length));
        if (!isInside(resDir, target)) {
          res.writeHead(403, { 'Content-Type': 'text/plain; charset=utf-8' });
          res.end('Forbidden');
          return;
        }
        serveStaticFile(res, target);
        return;
      }

      // Main SPA entry (`/` or `/p/<projectId>` or `/all`)
      if (url.pathname === '/' || url.pathname === '/all' || url.pathname.startsWith('/p/')) {
        const listed = listProjects();
        const everyProject = url.pathname === '/all' || listed.length === 0;
        const requestedId = url.pathname.startsWith('/p/') ? decodeURIComponent(url.pathname.slice(3).split('/')[0] ?? '') : undefined;
        const projectIdChosen = everyProject ? undefined : listed.find((p) => p.id === requestedId)?.id ?? listed[0]?.id;
        res.writeHead(200, {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-store',
          'X-Content-Type-Options': 'nosniff',
        });
        res.end(renderBootPage({ version, theme: currentTheme, projectId: projectIdChosen, everyProject }));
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
    void (async () => {
      const checked = await auth.verifyRequest(req);
      if (!checked.ok) {
        socket.write(`HTTP/1.1 ${checked.status} Unauthorized\r\nConnection: close\r\n\r\n`);
        socket.destroy();
        return;
      }

      const preview = isPreviewRequest(req);
      if (preview) {
        proxyPreviewUpgrade(req, socket, head, preview.target, preview.forwardPath);
        return;
      }

      const url = new URL(req.url ?? '/', `http://${req.headers.host ?? 'localhost'}`);
      if (url.pathname !== '/ws') {
        socket.write('HTTP/1.1 404 Not Found\r\nConnection: close\r\n\r\n');
        socket.destroy();
        return;
      }

      const ws = upgradeWebSocket(req, socket, head);
      if (!ws) {
        return;
      }

      const listed = listProjects();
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
      if (initialShown !== 'all') {
        attachClientMain(client, initialShown);
      }
      ws.sendJson({ ch: 'shell', type: 'theme', theme: currentTheme });
      ws.sendJson({ ch: 'projects', value: projectsSnapshot(client.shown) });
      for (const eng of engines.values()) {
        safeSendEngine(eng, { type: 'shown', shown: true });
      }
      broadcastAttended();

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
          const eng = client.mainProjectId ? engines.get(client.mainProjectId) : undefined;
          forwardWithDedupe(eng, client.mainPortId, parsed.data, (resp) => {
            if (!ws.closed) {
              ws.sendJson({ ch: 'main', data: resp });
            }
          });
        } else if (ch === 'port:open' && typeof parsed.projectId === 'string') {
          const eng = engines.get(parsed.projectId);
          if (eng && !client.extraPorts.has(parsed.projectId)) {
            const pid = openVirtualPort(eng, (data) => {
              if (!ws.closed) {
                ws.sendJson({ ch: 'port', projectId: parsed.projectId, data });
              }
            });
            if (pid) {
              client.extraPorts.set(parsed.projectId, pid);
            }
          }
        } else if (ch === 'port:msg' && typeof parsed.projectId === 'string') {
          const eng = engines.get(parsed.projectId);
          const pid = client.extraPorts.get(parsed.projectId) ?? null;
          forwardWithDedupe(eng, pid, parsed.data, (resp) => {
            if (!ws.closed) {
              ws.sendJson({ ch: 'port', projectId: parsed.projectId, data: resp });
            }
          });
        } else if (ch === 'port:close' && typeof parsed.projectId === 'string') {
          const pid = client.extraPorts.get(parsed.projectId) ?? null;
          client.extraPorts.delete(parsed.projectId);
          closeVirtualPort(engines.get(parsed.projectId), pid);
        } else if (ch === 'projects:switch' && typeof parsed.to === 'string') {
          const to = parsed.to;
          client.shown = to;
          attachClientMain(client, to === 'all' ? null : to);
          ws.sendJson({ ch: 'projects', value: projectsSnapshot(client.shown) });
        } else if (ch === 'projects:add' && typeof parsed.folder === 'string') {
          const added = addProjectFolder(parsed.folder);
          if (added.ok) {
            client.shown = added.entry.id;
            attachClientMain(client, added.entry.id);
            broadcastProjects();
          } else {
            ws.sendJson({ ch: 'shell', type: 'say', text: added.problem });
          }
        } else if (ch === 'projects:addAgain' && typeof parsed.root === 'string') {
          const added = addProjectFolder(parsed.root);
          if (added.ok) {
            client.shown = added.entry.id;
            attachClientMain(client, added.entry.id);
            broadcastProjects();
          }
        }
      });

      ws.onClose(() => {
        clients.delete(client);
        attachClientMain(client, null);
        for (const [pid, vpid] of client.extraPorts) {
          closeVirtualPort(engines.get(pid), vpid);
        }
        client.extraPorts.clear();
        if (clients.size === 0) {
          for (const eng of engines.values()) {
            safeSendEngine(eng, { type: 'shown', shown: false });
          }
        }
        broadcastAttended();
      });
    })().catch(() => {
      socket.destroy();
    });
  });

  const addProjectFolder = (folder: string): { ok: true; entry: ProjectEntry } | { ok: false; problem: string } => {
    const clean = folder.trim();
    if (!clean || !path.isAbsolute(clean) || !fs.existsSync(clean) || !fs.statSync(clean).isDirectory()) {
      return { ok: false, problem: `That folder does not exist: ${clean || '(empty)'}` };
    }
    const existingId = projectId(clean);
    const entry = addProject(clean);
    if (spawnEngines) {
      startEngine(entry);
    }
    if (!activePreviewProjectId) {
      activePreviewProjectId = existingId;
    }
    broadcastProjects();
    return { ok: true, entry };
  };

  await new Promise<void>((resolve, reject) => {
    httpServer.once('error', reject);
    httpServer.listen(requestedPort, host, () => {
      httpServer.off('error', reject);
      resolve();
    });
  });

  const address = httpServer.address();
  const actualPort = typeof address === 'object' && address ? address.port : requestedPort;
  log('info', 'listening', { host, port: actualPort, projects: listProjects().length });

  const close = async (): Promise<void> => {
    if (closing) {
      return;
    }
    closing = true;
    for (const client of [...clients]) {
      client.ws.close(1001, 'Server shutting down');
    }
    clients.clear();

    const live = [...engines.values()].filter((one) => {
      if (one.restartTimer) {
        clearTimeout(one.restartTimer);
      }
      return one.child.pid !== undefined && one.child.exitCode === null && one.child.signalCode === null;
    });
    if (live.length) {
      await new Promise<void>((resolve) => {
        let left = live.length;
        const done = () => {
          clearTimeout(timer);
          resolve();
        };
        const timer = setTimeout(() => {
          for (const one of live) {
            if (one.child.exitCode === null) {
              try {
                one.child.kill('SIGKILL');
              } catch {
                // (already gone)
              }
            }
          }
          resolve();
        }, 10_000);
        for (const one of live) {
          let settled = false;
          const step = () => {
            if (settled) {
              return;
            }
            settled = true;
            if (--left <= 0) {
              done();
            }
          };
          one.child.once('exit', step);
          if (!safeSendEngine(one, { type: 'quit' })) {
            step();
          }
        }
      });
    }
    engines.clear();
    await new Promise<void>((resolve) => httpServer.close(() => resolve()));
  };

  // Suppress unused import lint on projectHome if only used in future server helpers
  void projectHome;

  return { server: httpServer, port: actualPort, host, health, addProjectFolder, close };
}
