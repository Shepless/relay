import { createHash } from 'node:crypto';
import { isLoopbackUrl, oauthUrlProblem } from '@relay-v3/contract';
import { boundedFetch } from './bounded-fetch.js';

const METADATA_MAX_BYTES = 256 * 1024;
const TOKEN_MAX_BYTES = 64 * 1024;

/** Messages here are fixed text plus, at most, an RFC 6749 error code: never a response body, token or secret. */
export class OAuthError extends Error {}

interface OAuthDeps {
  fetch: typeof fetch;
  signal?: AbortSignal;
}

export interface OAuthEndpoints {
  /** RFC 8707 resource indicator sent with every authorize and token request. */
  resource: string;
  authorizationEndpoint: string;
  tokenEndpoint: string;
  registrationEndpoint: string | null;
  tokenAuthMethods: string[];
  /** From the `WWW-Authenticate` challenge; null when the server gave none. */
  scope: string | null;
}

interface OAuthClient {
  clientId: string;
  clientSecret?: string;
}

interface OAuthTokens {
  accessToken: string;
  /** Null when the server did not issue or rotate one; the caller keeps its stored token. */
  refreshToken: string | null;
  expiresInSeconds: number | null;
}

type RefreshOutcome =
  | { kind: 'ok'; tokens: OAuthTokens }
  | { kind: 'reauthorise' }
  | { kind: 'transient' };

const limits = (deps: OAuthDeps, maxBytes?: number) => ({
  ...(maxBytes === undefined ? {} : { maxBytes }),
  ...(deps.signal ? { signal: deps.signal } : {}),
});

type Json = Record<string, unknown>;

const isObject = (value: unknown): value is Json => typeof value === 'object' && value !== null && !Array.isArray(value);
const text = (value: unknown): string | null => (typeof value === 'string' && value !== '' ? value : null);

export const randomToken = (random: (bytes: number) => Uint8Array): string => Buffer.from(random(32)).toString('base64url');

/** RFC 7636 `S256`. */
export const codeChallenge = (verifier: string): string => createHash('sha256').update(verifier).digest('base64url');

async function getJson(deps: OAuthDeps, url: string): Promise<Json | null> {
  try {
    const response = await boundedFetch(deps.fetch, url, { headers: { accept: 'application/json' } }, limits(deps, METADATA_MAX_BYTES));
    if (response.status !== 200) {
      response.close();
      return null;
    }
    const parsed: unknown = JSON.parse(await response.read());
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

async function challengeOf(deps: OAuthDeps, mcpUrl: string): Promise<{ metadataUrl: string | null; scope: string | null }> {
  const init = { jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'Relay', version: '1' } } };
  try {
    const response = await boundedFetch(deps.fetch, mcpUrl, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json, text/event-stream' },
      body: JSON.stringify(init),
    }, limits(deps));
    response.close();
    const header = response.status === 401 ? (response.headers.get('www-authenticate') ?? '') : '';
    // Auth-param names are case-insensitive (RFC 9110 §11.2).
    return { metadataUrl: text(/\bresource_metadata="([^"]+)"/i.exec(header)?.[1]), scope: text(/\bscope="([^"]+)"/i.exec(header)?.[1]) };
  } catch {
    throw new OAuthError('Could not reach the server');
  }
}

/** The document's `resource` must be the MCP URL's origin with a segment-bounded path prefix of it (RFC 9728 §3.3). */
const coversMcpUrl = (resource: string, mcp: URL): boolean => {
  let res: URL;
  try {
    res = new URL(resource);
  } catch {
    return false;
  }
  if (res.origin !== mcp.origin || res.hash !== '' || (res.search !== '' && res.search !== mcp.search)) return false;
  const resPath = res.pathname.replace(/\/+$/, '');
  const mcpPath = mcp.pathname.replace(/\/+$/, '');
  return mcpPath === resPath || mcpPath.startsWith(`${resPath}/`);
};

async function protectedResource(deps: OAuthDeps, mcp: URL, hint: string | null, allowLoopback: boolean): Promise<{ issuer: string; resource: string } | null> {
  const path = mcp.pathname === '/' ? '' : mcp.pathname;
  const candidates = [hint, `${mcp.origin}/.well-known/oauth-protected-resource${path}`, `${mcp.origin}/.well-known/oauth-protected-resource`];
  for (const url of new Set(candidates.filter((c): c is string => c !== null && oauthUrlProblem(c, { allowLoopback }) === null))) {
    const doc = await getJson(deps, url);
    const servers = doc?.authorization_servers;
    const issuer = Array.isArray(servers) ? text(servers[0]) : null;
    if (!doc || !issuer) continue;
    // RFC 9728 §3.3: a document that does not name its resource proves nothing about who owns it.
    const resource = text(doc.resource);
    if (resource === null || !coversMcpUrl(resource, mcp)) throw new OAuthError('The sign-in server does not belong to this MCP server');
    return { issuer, resource };
  }
  return null;
}

async function authorizationServer(deps: OAuthDeps, issuerUrl: string): Promise<Json | null> {
  const issuer = new URL(issuerUrl);
  const path = issuer.pathname === '/' ? '' : issuer.pathname;
  const candidates = [
    `${issuer.origin}/.well-known/oauth-authorization-server${path}`,
    `${issuer.origin}/.well-known/openid-configuration${path}`,
    `${issuerUrl.replace(/\/+$/, '')}/.well-known/openid-configuration`,
  ];
  for (const url of new Set(candidates)) {
    const doc = await getJson(deps, url);
    if (doc) return doc;
  }
  return null;
}

const notOffered = (): OAuthError => new OAuthError('This server does not advertise OAuth sign-in');

/**
 * Validates RFC 8414 metadata: it names the issuer it was fetched for (§3.3, exact string match), both endpoints are
 * present, PKCE `S256` is offered, and every endpoint is safe to send secrets to.
 */
function serverEndpoints(meta: Json | null, issuerUrl: string, allowLoopback: boolean): Omit<OAuthEndpoints, 'resource' | 'scope'> {
  const authorizationEndpoint = text(meta?.authorization_endpoint);
  const tokenEndpoint = text(meta?.token_endpoint);
  if (!meta || !authorizationEndpoint || !tokenEndpoint) throw notOffered();
  if (meta.issuer !== issuerUrl) throw new OAuthError('The sign-in server does not match its advertised issuer');
  const methods = meta.code_challenge_methods_supported;
  if (!Array.isArray(methods) || !methods.includes('S256')) throw new OAuthError('This server does not support PKCE S256');
  const registrationEndpoint = text(meta.registration_endpoint);
  const urls = [authorizationEndpoint, tokenEndpoint, ...(registrationEndpoint ? [registrationEndpoint] : [])];
  if (urls.some((url) => oauthUrlProblem(url, { allowLoopback }) !== null)) throw new OAuthError('This server advertises an insecure OAuth endpoint');
  const authMethods = meta.token_endpoint_auth_methods_supported;
  return {
    authorizationEndpoint,
    tokenEndpoint,
    registrationEndpoint,
    tokenAuthMethods: Array.isArray(authMethods) ? authMethods.filter((m): m is string => typeof m === 'string') : [],
  };
}

/** RFC 9728 → RFC 8414 discovery. Servers on the 2025-03-26 spec publish no resource metadata, so their origin is tried as the issuer. */
export async function discover(deps: OAuthDeps, mcpUrl: string): Promise<OAuthEndpoints> {
  const mcp = new URL(mcpUrl);
  const challenge = await challengeOf(deps, mcpUrl);
  // Loopback endpoints are reachable only when the MCP server itself is on loopback, never from a remote server's metadata.
  const allowLoopback = isLoopbackUrl(mcp.href);
  const found = await protectedResource(deps, mcp, challenge.metadataUrl, allowLoopback);
  const issuer = found?.issuer ?? mcp.origin;
  if (oauthUrlProblem(issuer, { allowLoopback }) !== null) throw notOffered();
  const endpoints = serverEndpoints(await authorizationServer(deps, issuer), issuer, allowLoopback);
  return { resource: found?.resource ?? mcp.href, ...endpoints, scope: challenge.scope };
}

/** RFC 7591 Dynamic Client Registration as a public client. */
export async function register(deps: OAuthDeps, endpoints: OAuthEndpoints, redirectUri: string): Promise<OAuthClient> {
  if (!endpoints.registrationEndpoint) throw new OAuthError('This server needs a client ID — enter one under OAuth');
  const body = {
    client_name: 'Relay',
    redirect_uris: [redirectUri],
    grant_types: ['authorization_code', 'refresh_token'],
    response_types: ['code'],
    token_endpoint_auth_method: 'none',
  };
  let status: number;
  let raw: string;
  try {
    const response = await boundedFetch(deps.fetch, endpoints.registrationEndpoint, {
      method: 'POST',
      headers: { 'content-type': 'application/json', accept: 'application/json' },
      body: JSON.stringify(body),
    }, limits(deps, TOKEN_MAX_BYTES));
    status = response.status;
    raw = await response.read();
  } catch {
    throw new OAuthError('Could not reach the authorization server');
  }
  const clientId = status === 200 || status === 201 ? text(parseJson(raw)?.client_id) : null;
  if (!clientId) throw new OAuthError('The server refused to register Relay as a client');
  return { clientId };
}

export function authorizationUrl(
  endpoints: OAuthEndpoints,
  request: { clientId: string; redirectUri: string; state: string; verifier: string },
): string {
  const url = new URL(endpoints.authorizationEndpoint);
  const params: Record<string, string> = {
    response_type: 'code',
    client_id: request.clientId,
    redirect_uri: request.redirectUri,
    state: request.state,
    code_challenge: codeChallenge(request.verifier),
    code_challenge_method: 'S256',
    resource: endpoints.resource,
  };
  if (endpoints.scope) params.scope = endpoints.scope;
  for (const [key, value] of Object.entries(params)) url.searchParams.set(key, value);
  return url.href;
}

function parseJson(raw: string): Json | null {
  try {
    const parsed: unknown = JSON.parse(raw);
    return isObject(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function parseTokens(doc: Json | null): OAuthTokens | null {
  const accessToken = text(doc?.access_token);
  if (!doc || !accessToken || String(doc.token_type).toLowerCase() !== 'bearer') return null;
  const expires = doc.expires_in;
  return {
    accessToken,
    refreshToken: text(doc.refresh_token),
    expiresInSeconds: typeof expires === 'number' && expires > 0 ? expires : null,
  };
}

/** HTTP Basic unless the server lists only `client_secret_post`; a client without a secret authenticates by `client_id` alone. */
function tokenRequest(endpoints: OAuthEndpoints, client: OAuthClient, fields: Record<string, string>): RequestInit {
  const form = new URLSearchParams({ ...fields, resource: endpoints.resource });
  const headers: Record<string, string> = { 'content-type': 'application/x-www-form-urlencoded', accept: 'application/json' };
  const { clientId, clientSecret } = client;
  const { tokenAuthMethods } = endpoints;
  const postOnly = tokenAuthMethods.length > 0 && !tokenAuthMethods.includes('client_secret_basic') && tokenAuthMethods.includes('client_secret_post');
  if (clientSecret !== undefined && !postOnly) {
    // RFC 6749 §2.3: credentials go in one place only, so Basic omits `client_id` from the body.
    headers.authorization = `Basic ${Buffer.from(`${encodeURIComponent(clientId)}:${encodeURIComponent(clientSecret)}`).toString('base64')}`;
  } else {
    form.set('client_id', clientId);
    if (clientSecret !== undefined) form.set('client_secret', clientSecret);
  }
  return { method: 'POST', headers, body: form.toString() };
}

async function postToken(deps: OAuthDeps, endpoints: OAuthEndpoints, init: RequestInit): Promise<{ status: number; doc: Json | null }> {
  const response = await boundedFetch(deps.fetch, endpoints.tokenEndpoint, init, limits(deps, TOKEN_MAX_BYTES));
  return { status: response.status, doc: parseJson(await response.read()) };
}

const errorCode = (doc: Json | null): string => {
  const code = text(doc?.error);
  return code !== null && /^[a-z_]{1,40}$/.test(code) ? code : 'unknown_error';
};

export async function exchange(
  deps: OAuthDeps,
  endpoints: OAuthEndpoints,
  client: OAuthClient,
  grant: { code: string; redirectUri: string; verifier: string },
): Promise<OAuthTokens> {
  const init = tokenRequest(endpoints, client, { grant_type: 'authorization_code', code: grant.code, redirect_uri: grant.redirectUri, code_verifier: grant.verifier });
  let result: { status: number; doc: Json | null };
  try {
    result = await postToken(deps, endpoints, init);
  } catch {
    throw new OAuthError('Could not reach the authorization server');
  }
  if (result.status !== 200) throw new OAuthError(`Sign-in was refused (${errorCode(result.doc)})`);
  const tokens = parseTokens(result.doc);
  if (!tokens) throw new OAuthError('The server did not return a usable access token');
  return tokens;
}

/** Never throws: callers branch on the outcome and decide the stored status. */
export async function refresh(deps: OAuthDeps, endpoints: OAuthEndpoints, client: OAuthClient, refreshToken: string): Promise<RefreshOutcome> {
  let result: { status: number; doc: Json | null };
  try {
    result = await postToken(deps, endpoints, tokenRequest(endpoints, client, { grant_type: 'refresh_token', refresh_token: refreshToken }));
  } catch {
    return { kind: 'transient' };
  }
  if (result.status === 200) {
    const tokens = parseTokens(result.doc);
    return tokens ? { kind: 'ok', tokens } : { kind: 'transient' };
  }
  // 408/429 are rate or timing limits, not a revoked grant.
  const transient = result.status >= 500 || result.status === 408 || result.status === 429;
  return transient ? { kind: 'transient' } : { kind: 'reauthorise' };
}
