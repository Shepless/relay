// The domain model of an external MCP server an owner registers once and projects opt into: limits, slug and URL rules,
// which sessions a role scope reaches, the one display status, and the public and resolved shapes. Pure: no Node, no DOM.
import { count, name, timestamp } from './rpc/common';
import { array, boolean, discriminated, literal, nullable, object, oneOf, string, type Infer } from './schema';

export const MCP_ROLE_SCOPES = ['lead_and_playbooks', 'all_agents'] as const;
export type McpRoleScope = (typeof MCP_ROLE_SCOPES)[number];
export const MCP_AUTH_MODES = ['none', 'oauth', 'headers'] as const;
export const MCP_TOOL_WARN_THRESHOLD = 25;
export const MCP_LIMITS = { servers: 50, name: 64, url: 2048, args: 32, arg: 1024, entries: 16, key: 128, value: 4096, toolNames: 100, toolName: 64 } as const;

/** The kinds of session an external server can attach to. `/btw` and release notes have none and never attach. */
export type McpSessionKind = 'lead' | 'chat' | 'playbook' | 'delivery';

/** The WHATWG `URL` every runtime provides; this package's `lib` has no DOM or Node typings, so only what is read is declared. */
interface ParsedUrl {
  readonly protocol: string;
  readonly username: string;
  readonly password: string;
  readonly hash: string;
  readonly hostname: string;
}
declare const URL: new (value: string) => ParsedUrl;

const SLUG_MAX = 32;
const RESERVED_SLUG = /^relay(-|$)/;

/** Lower-cased, runs of anything outside [a-z0-9] become '-', trimmed of '-', cut to 32. */
export function mcpSlugOf(value: string): string {
  return value.toLowerCase().replace(/[^a-z0-9]+/g, '-').replace(/^-+|-+$/g, '').slice(0, SLUG_MAX).replace(/-+$/, '');
}

/** Why `value` cannot be used as a server name, or null. */
export function mcpNameProblem(value: string): string | null {
  if (value.trim() === '') return 'a name is required';
  if (value.length > MCP_LIMITS.name) return `a name is at most ${MCP_LIMITS.name} characters`;
  const slug = mcpSlugOf(value);
  if (slug === '') return 'a name needs at least one letter or digit';
  return RESERVED_SLUG.test(slug) ? "names 'relay' and 'relay-…' are reserved for Relay's own tools" : null;
}

function ipv4Of(host: string): readonly number[] | null {
  const match = /^(\d{1,3})\.(\d{1,3})\.(\d{1,3})\.(\d{1,3})$/.exec(host);
  if (match === null) return null;
  const octets = match.slice(1).map(Number);
  return octets.every((octet) => octet <= 255) ? octets : null;
}

/** An IPv4-mapped IPv6 host (`::ffff:a9fe:a9fe`) as its IPv4 octets, so the IPv4 rules cannot be sidestepped. */
function mappedIpv4Of(host: string): readonly number[] | null {
  const match = /^::ffff:([0-9a-f]{1,4}):([0-9a-f]{1,4})$/.exec(host);
  if (match === null) return null;
  const high = parseInt(match[1] ?? '', 16);
  const low = parseInt(match[2] ?? '', 16);
  return [high >> 8, high & 255, low >> 8, low & 255];
}

interface Host {
  readonly v4: readonly number[] | null;
  readonly v6: string | null;
  readonly name: string;
}

function hostOf(url: ParsedUrl): Host {
  const bare = url.hostname.replace(/^\[|\]$/g, '').toLowerCase();
  const isV6 = bare.includes(':');
  return { v4: isV6 ? mappedIpv4Of(bare) : ipv4Of(bare), v6: isV6 ? bare : null, name: bare };
}

function isLinkLocal(host: Host): boolean {
  if (host.v4 !== null) return host.v4[0] === 169 && host.v4[1] === 254;
  return host.v6 !== null && /^fe[89ab]/.test(host.v6);
}

function isLoopback(host: Host): boolean {
  if (host.v4 !== null) return host.v4[0] === 127;
  return host.name === 'localhost' || host.name === '::1';
}

/** RFC 1918: 10/8, 172.16/12, 192.168/16. */
function isPrivateV4([a, b = 0]: readonly number[]): boolean {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isPrivateHost(host: Host): boolean {
  if (isLoopback(host)) return true;
  if (host.v4 !== null) return isPrivateV4(host.v4);
  if (host.v6 !== null) return /^f[cd]/.test(host.v6);
  return !host.name.includes('.') || host.name.endsWith('.local') || host.name.endsWith('.internal');
}

function parseUrl(value: string): ParsedUrl | string {
  try {
    return new URL(value);
  } catch {
    return 'not a valid URL';
  }
}

/**
 * Why `url` cannot be an MCP endpoint, or null. Refused: anything but http:/https:, userinfo, a fragment, over 2048
 * chars, a link-local host, and http: on any host that is not loopback or private.
 */
export function mcpUrlProblem(value: string): string | null {
  if (value.length > MCP_LIMITS.url) return `a URL is at most ${MCP_LIMITS.url} characters`;
  const url = parseUrl(value);
  if (typeof url === 'string') return url;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'only http: and https: URLs are allowed';
  if (url.username !== '' || url.password !== '') return 'a URL may not carry a username or password';
  if (url.hash !== '') return 'a URL may not have a fragment';
  const host = hostOf(url);
  if (isLinkLocal(host)) return 'link-local addresses are not allowed';
  return url.protocol === 'http:' && !isPrivateHost(host) ? 'http: is only allowed for localhost and private networks; use https:' : null;
}

/** Why `url` cannot be an OAuth endpoint, or null: https: only, or http: on loopback; no userinfo. */
export function oauthUrlProblem(value: string): string | null {
  const url = parseUrl(value);
  if (typeof url === 'string') return url;
  if (url.username !== '' || url.password !== '') return 'a URL may not carry a username or password';
  if (url.protocol === 'https:') return null;
  return url.protocol === 'http:' && isLoopback(hostOf(url)) ? null : 'OAuth endpoints must use https: (http: only on localhost)';
}

/** The one rule for which sessions a scope reaches. */
export function mcpAttachesTo(scope: McpRoleScope, kind: McpSessionKind): boolean {
  return scope === 'all_agents' || kind === 'lead' || kind === 'playbook';
}

const oauthState = object({
  status: oneOf(['connected', 'auth_required', 'error']),
  clientId: nullable(string()),
  clientRegistration: nullable(oneOf(['dynamic', 'manual'])),
  hasClientSecret: boolean(),
  scope: nullable(string()),
  expiresAt: nullable(timestamp),
  lastError: nullable(string()),
});

/** Public server shape: what every reader sees, never a sealed value. `value` is set only for unlocked entry rows. */
export const mcpServerSchema = object({
  id: name,
  name,
  slug: name,
  transport: oneOf(['http', 'stdio']),
  url: nullable(string()),
  httpKind: oneOf(['http', 'sse']),
  authMode: oneOf(MCP_AUTH_MODES),
  command: nullable(string()),
  args: array(string()),
  entries: array(object({ kind: oneOf(['header', 'env']), key: name, hint: string(), sealed: boolean(), value: nullable(string()) })),
  oauth: nullable(oauthState),
  defaultScope: oneOf(MCP_ROLE_SCOPES),
  status: oneOf(['untested', 'connected', 'error']),
  toolCount: nullable(count),
  toolNames: array(string()),
  lastTestedAt: nullable(timestamp),
  lastError: nullable(string()),
  usedByProjects: count,
  createdAt: timestamp,
  updatedAt: timestamp,
});
export type McpServer = Infer<typeof mcpServerSchema>;

/** The one display status every card, panel row and Lead answer derives from. */
export function mcpCardStatus(server: McpServer): 'connected' | 'untested' | 'error' | 'auth_required' {
  if (server.authMode !== 'oauth' || server.oauth?.status === 'connected') return server.status;
  return server.oauth?.status === 'error' ? 'error' : 'auth_required';
}

export const mcpIsLarge = (server: McpServer): boolean => (server.toolCount ?? 0) >= MCP_TOOL_WARN_THRESHOLD;

/** Whether a project may switch it on and an engine is told of it. */
export const mcpAttachable = (server: McpServer): boolean => {
  const status = mcpCardStatus(server);
  return status === 'connected' || status === 'untested';
};

const pair = object({ name: string(1), value: string() });

/** A server with its secrets unsealed: engine memory only, crossing IPC in `host.answer` and nowhere else. */
export const resolvedMcpServer = discriminated(
  'transport',
  object({ transport: literal('stdio'), id: name, slug: name, command: string(1), args: array(string()), env: array(pair) }),
  object({ transport: literal('http'), id: name, slug: name, url: string(1), headers: array(pair) }),
  object({ transport: literal('sse'), id: name, slug: name, url: string(1), headers: array(pair) }),
);
export type ResolvedMcpServer = Infer<typeof resolvedMcpServer>;
