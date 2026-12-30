import { githubWebhookUrl, WORKER_PATHS } from '@relay-v3/contract';
import { randomUUID } from 'node:crypto';
import type { DatabaseSync } from 'node:sqlite';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Duplex } from 'node:stream';
import { isDirectLocal, isLoopback, type AuthProvider } from './auth/provider';
import type { TokenGate } from './auth/token';
import { unlockPage } from './auth/unlock-page';
import { MONOGRAM_PATH } from './http/monogram-icon';
import { json } from './http/router';
import { WORKER_FILE_PATH } from './http/worker-files';
import type { PreviewUpgrade } from './previews/manager';
import type { PreviewRouteProber } from './previews/route-probe';
import { isOwnOrigin, refuseUpgrade } from './previews/proxy';
import { workerTransportAllowed, type WorkerLink } from './worker/link';

export { bearerProvider, localProvider, type AuthProvider } from './auth/provider';
export { cloudflareAccessProvider } from './auth/cloudflare';
export { tokenProvider } from './auth/token';
export { LeaseArbiter } from './control/leases';
export { SubscriptionService } from './control/subscriptions';
export type { ProviderTools } from './providers/types';
export { globalHandlers } from './control/rpcs';
export type { ActiveEngines } from './control/engines';
export { EngineSupervisor } from './supervisor/supervisor';
export { PreviewManager } from './previews/manager';
export { ConsoleAdapter } from './previews/console';
export { ExternalAdapter } from './previews/external';
export { WebComposeAdapter } from './previews/web-compose';
export { WebProcessAdapter } from './previews/web-process';
export type { EngineChild } from './supervisor/ipc-bridge';

interface Health {
  ok: boolean;
  foreignKeys: boolean;
}

/** Health of the server's open `global.db` connection. */
function health(db: DatabaseSync): Health {
  const row = db.prepare('PRAGMA foreign_keys').get() as { foreign_keys: number } | undefined;
  const foreignKeys = row?.foreign_keys === 1;
  return { ok: foreignKeys, foreignKeys };
}

/** Whether the request's sign-in lets it in: the identity, or the status and error to refuse it with. */
async function admit(auth: AuthProvider, req: IncomingMessage): Promise<{ ok: true; sessionId?: string | undefined } | { ok: false; status: number; error: string }> {
  try {
    const identity = await auth.authenticate({ headers: req.headers, remoteAddress: req.socket.remoteAddress });
    return identity ? { ok: true, sessionId: identity.sessionId } : { ok: false, status: 401, error: 'Not signed in' };
  } catch (error) {
    return { ok: false, status: 503, error: `Sign-in could not be checked: ${error instanceof Error ? error.message : String(error)}` };
  }
}

type Serve = (req: IncomingMessage, res: ServerResponse) => void | Promise<void>;

/**
 * The server's front door: every request passes `auth` before it reaches `serve` (the HTTP routes), except
 * `GET /api/health` from this machine, so the container's own health probe needs no credential, the one-time
 * probe of a running preview-route test, and `GET`/`HEAD` of Relay's exact public PWA manifest/icon paths, needed before
 * sign-in and by background OS notification/WebAPK fetches. Those go straight to `publicAssets.serve` (Relay's own built
 * files, never the preview proxy in front of `serve`), and never on a preview host, whose paths are its private app's. A
 * worker's pairing request goes the same way when its transport can safely carry the code, and so do a remote worker's
 * job-file requests: their route has its own sign-in. A provider that
 * cannot decide answers 503. Health carries this process's `bootId` and is never cached, so a client polling it sees
 * a restart (or rollback) as a changed id rather than a stale answer.
 */
export function guardedHandler(options: { db: DatabaseSync; auth: AuthProvider; version: string; bootId?: string; serve: Serve; authGate?: () => TokenGate | undefined; routeProber?: Pick<PreviewRouteProber, 'answer'>; publicAssets?: PublicAssets }) {
  const { db, auth, version, serve, authGate, routeProber, publicAssets } = options;
  const bootId = options.bootId ?? randomUUID();
  const probed = (req: IncomingMessage, res: ServerResponse): boolean => routeProber?.answer(req, res) === true;
  const answerHealth = (res: ServerResponse): void => {
    const { ok } = health(db);
    res.setHeader('cache-control', 'no-store');
    json(res, ok ? 200 : 503, { ok, version, bootId });
  };
  return async (req: IncomingMessage, res: ServerResponse): Promise<void> => {
    const path = requestPath(req);
    const isHealth = req.method === 'GET' && path === '/api/health';
    if (isHealth && isLoopback(req.socket.remoteAddress)) return answerHealth(res);
    // a wildcard-route self-test's probe arrives from the internet, so it is answered ahead of sign-in, and only while one runs
    if (probed(req, res)) return;
    if (publicAssets && isPublicRoute(publicAssets, req, path)) return servePublic(publicAssets, req, res, path);
    const gate = authGate?.();
    if (gate && isSessionRoute(req, path)) return guardSession(gate, path, req, res);
    const admitted = await admit(auth, req);
    if (!admitted.ok) return refuseRequest(admitted, gate !== undefined, path, req, res);
    if (isHealth) return answerHealth(res);
    await serve(req, res);
  };
}

/** Relay's own static files (bypassing the preview proxy), and which hosts are previews' rather than Relay's. */
interface PublicAssets {
  serve: Serve;
  /** Whether the path names a project's current PNG icon. */
  isProjectIcon?: (path: string) => boolean;
  isPreviewHost: (host: string | undefined) => boolean;
}

/** Pathname only: a cache-busting `?t=` must still match health and public PWA paths, not the authenticated routes. */
const requestPath = (req: IncomingMessage): string => (req.url ?? '').split('?', 1)[0] ?? '';

/** Static brand/PWA assets needed by the unlock page, OS notification badges, and Android WebAPK minting. */
const PUBLIC_PWA_PATHS = new Set([
  '/manifest.json',
  '/favicon.ico',
  '/favicon.svg',
  '/icons/favicon-32.png',
  '/icons/apple-touch-icon.png',
  '/icons/icon-192.png',
  '/icons/icon-512.png',
  '/icons/icon-512-maskable.png',
  '/icons/badge-96.png',
]);

const isPublicPwaAsset = (assets: PublicAssets, req: IncomingMessage, path: string): boolean =>
  (req.method === 'GET' || req.method === 'HEAD') && (PUBLIC_PWA_PATHS.has(path) || MONOGRAM_PATH.test(path) || assets.isProjectIcon?.(path) === true) && !assets.isPreviewHost(req.headers.host);

/** GitHub cannot sign in: its deliveries carry the hook's own HMAC, checked by the route. Never on a preview host. */
const isGithubWebhook = (assets: PublicAssets, req: IncomingMessage, path: string): boolean =>
  req.method === 'POST' && path === GITHUB_WEBHOOK_PATH && !assets.isPreviewHost(req.headers.host);

const GITHUB_WEBHOOK_PATH = githubWebhookUrl('');

const isWorkerEntry = (path: string): boolean => path === WORKER_PATHS.pair || path === WORKER_PATHS.join;
const isWorkerPairing = (assets: PublicAssets, req: IncomingMessage, path: string): boolean =>
  req.method === 'POST' && isWorkerEntry(path) && !assets.isPreviewHost(req.headers.host);

/** A worker has no user sign-in: its job-file route checks the worker's own credential and transport. */
const isWorkerFile = (assets: PublicAssets, req: IncomingMessage, path: string): boolean =>
  WORKER_FILE_PATH.test(path) && !assets.isPreviewHost(req.headers.host);

/**
 * What is served ahead of sign-in: the PWA files, GitHub's signed webhook, a worker machine's pairing (by single-use code) or knock-to-join (inert
 * until the owner approves), and a worker's job files.
 */
const isPublicRoute = (assets: PublicAssets, req: IncomingMessage, path: string): boolean =>
  isPublicPwaAsset(assets, req, path) || isGithubWebhook(assets, req, path) || isWorkerPairing(assets, req, path) || isWorkerFile(assets, req, path);

/** A pairing code and the credential it buys are taken only over a transport safe to carry them. */
function servePublic(assets: PublicAssets, req: IncomingMessage, res: ServerResponse, path: string): void | Promise<void> {
  if (isWorkerEntry(path) && !workerTransportAllowed(req.headers, req.socket.remoteAddress)) {
    return json(res, 403, { error: 'Pair over HTTPS, a private network or Tailscale' });
  }
  return assets.serve(req, res);
}

const isSessionRoute = (req: IncomingMessage, path: string): boolean =>
  req.method === 'POST' && (path === '/api/auth/unlock' || path === '/api/auth/logout');

/** A browser page load that is not signed in gets the token unlock page (token mode only); anything else gets JSON. */
function refuseRequest(refusal: { status: number; error: string }, gated: boolean, path: string, req: IncomingMessage, res: ServerResponse): void {
  const pageLoad = req.method === 'GET' && !path.startsWith('/api/') && (req.headers.accept ?? '').includes('text/html');
  if (gated && refusal.status === 401 && pageLoad) return unlockPage(res);
  json(res, refusal.status, { error: refusal.error });
}

/** Unlock and logout run before the sign-in check; logout also refuses another site's page, as it changes this browser's session. */
async function guardSession(gate: TokenGate, path: string, req: IncomingMessage, res: ServerResponse): Promise<void> {
  if (path === '/api/auth/unlock') return gate.unlock(req, res);
  if (req.headers.origin !== undefined && !isOwnOrigin(req.headers.origin, req.headers.host)) return json(res, 403, { error: 'Cross-site request refused' });
  gate.logout(req, res);
}

/**
 * Whether a browser's upgrade comes from a page this server served. Browsers let any page open a WebSocket to any
 * host, sending its own `Origin`, so one whose host is not the request's own `Host` is another site's page reaching in.
 * A request with no `Origin` is not from a browser page.
 */
function sameOrigin(req: IncomingMessage): boolean {
  const origin = req.headers.origin;
  if (origin === undefined) return true;
  return isOwnOrigin(origin, req.headers.host);
}

/** What an upgrade is for, or the status that refuses it before any sign-in check. */
function upgradeTarget(req: IncomingMessage, previews: PreviewUpgrade | undefined): 'preview' | 'relay' | 'worker' | number {
  let path: string;
  try {
    path = new URL(req.url ?? '/', 'http://relay').pathname;
  } catch {
    return 400;
  }
  const preview = previews?.match(req) === true;
  const worker = !preview && path === WORKER_PATHS.link;
  if (!preview && !worker && path !== '/ws') return 404;
  if (!sameOrigin(req)) return 403;
  if (worker) return 'worker';
  return preview ? 'preview' : 'relay';
}

interface Held {
  readonly remote: boolean;
  sessionId?: string | undefined;
  /** Sessions logged out before this socket's own was known. */
  readonly endedWhileSigningIn: Set<string>;
}

/**
 * An upgrade is let through behind the same sign-in as every request, and only from this server's own pages. One for a
 * preview (`previews`) is proxied to it; any other is the `/ws` socket, and any other path is refused. `accept` is told
 * the cookie session that let the socket in; `endSession` cuts that session's preview sockets when it is logged out, and
 * `disconnectRemote` every preview socket that is not a direct local one, when who is let in changes. Both also cut an
 * upgrade still signing in, so one admitted by the old rules never reaches `accept` or a preview.
 *
 * A worker's upgrade (`workers`) goes straight to its link instead: a machine has no user sign-in, and these rules never
 * cut it — the link checks the transport and the worker's own credential.
 */
export function guardedUpgrade(
  auth: AuthProvider,
  accept: (req: IncomingMessage, socket: Duplex, head: Buffer, sessionId?: string) => void,
  previews?: PreviewUpgrade,
  workers?: Pick<WorkerLink, 'accept'>,
) {
  /** Sockets these rules can still cut: every upgrade while it signs in, and each preview socket until it closes. */
  const sockets = new Map<Duplex, Held>();
  const track = (req: IncomingMessage, socket: Duplex): Held => {
    const held: Held = { remote: !isDirectLocal({ headers: req.headers, remoteAddress: req.socket.remoteAddress }), endedWhileSigningIn: new Set() };
    sockets.set(socket, held);
    socket.once('close', () => sockets.delete(socket));
    return held;
  };
  const upgrade = async (req: IncomingMessage, socket: Duplex, head: Buffer): Promise<void> => {
    // Node has removed its own listeners by now: a reset while this is refused or signed in must not end the server
    socket.on('error', () => socket.destroy());
    const refuse = (status: number): void => refuseUpgrade(socket, status);
    const target = upgradeTarget(req, previews);
    if (typeof target === 'number') return refuse(target);
    if (target === 'worker') return workers ? workers.accept(req, socket, head) : refuse(404);
    // tracked before the sign-in check, so one admitted by rules that change while it is being checked is cut too
    const held = track(req, socket);
    const admitted = await admit(auth, req);
    if (socket.destroyed) return;
    if (!admitted.ok) return refuse(admitted.status);
    if (admitted.sessionId !== undefined && held.endedWhileSigningIn.has(admitted.sessionId)) return void socket.destroy();
    if (target === 'relay') {
      // from here the multiplexer holds it, and cuts it itself
      sockets.delete(socket);
      return accept(req, socket, head, admitted.sessionId);
    }
    held.sessionId = admitted.sessionId;
    await previews?.handle(req, socket, head).catch(() => refuse(502));
  };
  return Object.assign(upgrade, {
    endSession: (sessionId: string): void => {
      for (const [socket, held] of sockets) {
        // one still signing in has no session yet: it is checked against this once it does
        if (held.sessionId === undefined) held.endedWhileSigningIn.add(sessionId);
        else if (held.sessionId === sessionId) socket.destroy();
      }
    },
    disconnectRemote: (): void => {
      for (const [socket, held] of sockets) if (held.remote) socket.destroy();
    },
  });
}
