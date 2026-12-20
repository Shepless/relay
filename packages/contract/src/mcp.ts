// The domain model of an external MCP server an owner registers once and projects opt into: limits, slug and URL rules,
// which sessions a role scope reaches, the one display status, and the public and resolved shapes. Pure: no Node, no DOM.
import { count, name, timestamp } from './rpc/common';
import { array, boolean, discriminated, literal, nullable, object, oneOf, optional, string, type Infer } from './schema';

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

interface Host {
  readonly v4: readonly number[] | null;
  /** Eight 16-bit groups; an IPv4-mapped address is held in `v4` instead so the IPv4 rules cannot be sidestepped. */
  readonly v6: readonly number[] | null;
  readonly name: string;
}

const IPV6_GROUPS = 8;
const AWS_IMDS_V6 = [0xfd00, 0x0ec2, 0, 0, 0, 0, 0, 0x0254];
const GCP_METADATA_HOST = 'metadata.google.internal';

function ipv6PartOf(part: string): number[] | null {
  if (part === '') return [];
  const pieces = part.split(':');
  const groups: number[] = [];
  for (const [index, piece] of pieces.entries()) {
    const dotted = index === pieces.length - 1 ? ipv4Of(piece) : null;
    if (dotted !== null) {
      const [a = 0, b = 0, c = 0, d = 0] = dotted;
      groups.push(a * 256 + b, c * 256 + d);
    } else if (/^[0-9a-f]{1,4}$/.test(piece)) {
      groups.push(parseInt(piece, 16));
    } else {
      return null;
    }
  }
  return groups;
}

/** The eight groups of an IPv6 literal (lower-case, no brackets; `::` and a trailing dotted IPv4 accepted), or null. */
function ipv6GroupsOf(text: string): readonly number[] | null {
  const halves = (text.split('%')[0] ?? '').split('::');
  const head = ipv6PartOf(halves[0] ?? '');
  const tail = halves.length === 2 ? ipv6PartOf(halves[1] ?? '') : [];
  if (halves.length > 2 || head === null || tail === null) return null;
  if (halves.length === 1) return head.length === IPV6_GROUPS ? head : null;
  const missing = IPV6_GROUPS - head.length - tail.length;
  return missing >= 1 ? [...head, ...new Array<number>(missing).fill(0), ...tail] : null;
}

function hostOfName(bare: string): Host {
  if (!bare.includes(':')) return { v4: ipv4Of(bare), v6: null, name: bare };
  const groups = ipv6GroupsOf(bare);
  const [, , , , , mark = 0, high = 0, low = 0] = groups ?? [];
  const mapped = groups !== null && groups.slice(0, 5).every((group) => group === 0) && mark === 0xffff;
  return { v4: mapped ? [high >> 8, high & 255, low >> 8, low & 255] : null, v6: mapped ? null : groups, name: bare };
}

function hostOf(url: ParsedUrl): Host {
  return hostOfName(url.hostname.replace(/^\[|\]$/g, '').toLowerCase());
}

const sameGroups = (a: readonly number[], b: readonly number[]): boolean => a.every((group, index) => group === b[index]);

function isUnspecified(host: Host): boolean {
  if (host.v4 !== null) return host.v4[0] === 0;
  return host.v6 !== null && host.v6.every((group) => group === 0);
}

function isLinkLocal(host: Host): boolean {
  if (host.v4 !== null) return host.v4[0] === 169 && host.v4[1] === 254;
  return host.v6 !== null && ((host.v6[0] ?? 0) & 0xffc0) === 0xfe80;
}

function isLoopback(host: Host): boolean {
  if (host.v4 !== null) return host.v4[0] === 127;
  if (host.v6 !== null) return sameGroups(host.v6, [0, 0, 0, 0, 0, 0, 0, 1]);
  return host.name === 'localhost' || host.name.endsWith('.localhost');
}

/** Cloud instance-metadata endpoints that are not link-local IPv4: AWS's IPv6 IMDS and GCP's internal name. */
function isCloudMetadata(host: Host): boolean {
  if (host.v6 !== null) return sameGroups(host.v6, AWS_IMDS_V6);
  return host.name.replace(/\.$/, '') === GCP_METADATA_HOST;
}

/** RFC 1918: 10/8, 172.16/12, 192.168/16. */
function isPrivateV4([a, b = 0]: readonly number[]): boolean {
  return a === 10 || (a === 172 && b >= 16 && b <= 31) || (a === 192 && b === 168);
}

function isPrivateHost(host: Host): boolean {
  if (isLoopback(host)) return true;
  if (host.v4 !== null) return isPrivateV4(host.v4);
  if (host.v6 !== null) return ((host.v6[0] ?? 0) & 0xfe00) === 0xfc00;
  return !host.name.includes('.') || host.name.endsWith('.local') || host.name.endsWith('.internal');
}

/** The one address policy: never unspecified, link-local or a cloud metadata endpoint; loopback only when `allowLoopback`. */
function hostProblem(host: Host, allowLoopback: boolean): string | null {
  if (isUnspecified(host)) return 'unspecified addresses are not allowed';
  if (isLinkLocal(host)) return 'link-local addresses are not allowed';
  if (isCloudMetadata(host)) return 'cloud metadata addresses are not allowed';
  return !allowLoopback && isLoopback(host) ? 'loopback addresses are only allowed for a loopback MCP server' : null;
}

/** Why the IP literal `ip` (as a resolver returns it) may not be connected to, or null. Shared with the server's connect-time guard. */
export function mcpIpProblem(ip: string, opts: { readonly allowLoopback: boolean }): string | null {
  const host = hostOfName(ip.toLowerCase());
  return host.v4 === null && host.v6 === null ? 'not an IP address' : hostProblem(host, opts.allowLoopback);
}

function parseUrl(value: string): ParsedUrl | string {
  try {
    return new URL(value);
  } catch {
    return 'not a valid URL';
  }
}

/** True when `value` is a URL whose host is loopback (`127.0.0.0/8`, `::1`, `localhost`). */
export function isLoopbackUrl(value: string): boolean {
  const url = parseUrl(value);
  return typeof url !== 'string' && isLoopback(hostOf(url));
}

/** The URL rules every MCP and OAuth URL shares: length, syntax, scheme, no userinfo or fragment, and the address policy. */
function urlProblem(value: string, allowLoopback: boolean): ParsedUrl | string {
  if (value.length > MCP_LIMITS.url) return `a URL is at most ${MCP_LIMITS.url} characters`;
  const url = parseUrl(value);
  if (typeof url === 'string') return url;
  if (url.protocol !== 'http:' && url.protocol !== 'https:') return 'only http: and https: URLs are allowed';
  if (url.username !== '' || url.password !== '') return 'a URL may not carry a username or password';
  if (url.hash !== '') return 'a URL may not have a fragment';
  return hostProblem(hostOf(url), allowLoopback) ?? url;
}

/**
 * Why `url` cannot be an MCP endpoint, or null. Refused: anything but http:/https:, userinfo, a fragment, over 2048
 * chars, a link-local, unspecified or cloud-metadata host, and http: on any host that is not loopback or private.
 */
export function mcpUrlProblem(value: string): string | null {
  const url = urlProblem(value, true);
  if (typeof url === 'string') return url;
  return url.protocol === 'http:' && !isPrivateHost(hostOf(url)) ? 'http: is only allowed for localhost and private networks; use https:' : null;
}

/**
 * Why `url` cannot be an OAuth endpoint, or null: the MCP rules, plus https: only (http: on loopback). Loopback is
 * allowed only with `allowLoopback`, which callers set solely when the MCP server itself is on loopback.
 */
export function oauthUrlProblem(value: string, opts: { readonly allowLoopback?: boolean } = {}): string | null {
  const url = urlProblem(value, opts.allowLoopback === true);
  if (typeof url === 'string') return url;
  return url.protocol === 'https:' || isLoopback(hostOf(url)) ? null : 'OAuth endpoints must use https: (http: only on localhost)';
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

const resolvedOauth = object({ grantedAt: timestamp, expiresAt: nullable(timestamp) });

/** A server with its secrets unsealed: engine memory only, crossing IPC in `host.answer` and nowhere else. */
export const resolvedMcpServer = discriminated(
  'transport',
  object({ transport: literal('stdio'), id: name, slug: name, command: string(1), args: array(string()), env: array(pair) }),
  object({ transport: literal('http'), id: name, slug: name, url: string(1), headers: array(pair), oauth: optional(resolvedOauth) }),
  object({ transport: literal('sse'), id: name, slug: name, url: string(1), headers: array(pair), oauth: optional(resolvedOauth) }),
);
export type ResolvedMcpServer = Infer<typeof resolvedMcpServer>;
