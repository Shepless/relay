// Resolves the external MCP servers a new agent session starts with: filters the host's descriptors by session kind, pulls their
// fresh credentials on demand over IPC, and fingerprints them so a live chat notices a changed set or rotated credential.
import { createHash } from 'node:crypto';
import { MCP_RESOLVE_BATCH, mcpAttachesTo, type McpSessionKind, type ResolvedMcpServer } from '@relay-v3/contract';
import type { Snapshots } from '../views/session';

export interface ExternalMcp {
  /** The external servers a session of `kind` starts with, their fingerprint, and earliest OAuth bearer expiry (or null); empty (and no IPC) when none apply. */
  for(kind: McpSessionKind): Promise<{ readonly servers: readonly ResolvedMcpServer[]; readonly fingerprint: string; readonly validUntil: number | null }>;
}

const RESOLVE_TIMEOUT_MS = 15_000;
const NONE = { servers: [], fingerprint: '', validUntil: null } as const;

/** OAuth entries hash `grantedAt` in place of the rotating `Authorization` bearer and omit `expiresAt`, so routine refreshes keep the key stable. */
function fingerprintEntry(server: ResolvedMcpServer): unknown {
  if (server.transport === 'stdio' || !server.oauth) return server;
  const grantedAt = server.oauth.grantedAt;
  const headers = server.headers.map((header) =>
    header.name.toLowerCase() === 'authorization' ? { name: header.name, value: grantedAt } : header,
  );
  return { ...server, headers, oauth: { grantedAt } };
}

/** SHA-256 over the resolved entries in id order, so rotation or re-auth is detected without the route key holding plaintext. */
function fingerprintOf(servers: readonly ResolvedMcpServer[]): string {
  const sorted = [...servers].sort((a, b) => a.id.localeCompare(b.id)).map(fingerprintEntry);
  return createHash('sha256').update(JSON.stringify(sorted)).digest('hex');
}

/** Earliest non-null OAuth bearer expiry across `servers`, or null when none carry one. */
function validUntilOf(servers: readonly ResolvedMcpServer[]): number | null {
  let earliest: number | null = null;
  for (const server of servers) {
    if (server.transport === 'stdio' || !server.oauth || server.oauth.expiresAt === null) continue;
    earliest = earliest === null ? server.oauth.expiresAt : Math.min(earliest, server.oauth.expiresAt);
  }
  return earliest;
}

class ResolveTimeout extends Error {}

/** One `host.mcp.resolve` per batch of ids the IPC schema admits, so a project with many servers still resolves them all. */
async function resolveAll(ids: readonly string[], resolve: (serverIds: readonly string[]) => Promise<readonly ResolvedMcpServer[]>) {
  const batches: (readonly string[])[] = [];
  for (let at = 0; at < ids.length; at += MCP_RESOLVE_BATCH) batches.push(ids.slice(at, at + MCP_RESOLVE_BATCH));
  return (await Promise.all(batches.map(resolve))).flat();
}

export function externalMcp(deps: {
  readonly enabled: () => NonNullable<Snapshots['mcp']>;
  readonly resolve: (serverIds: readonly string[]) => Promise<readonly ResolvedMcpServer[]>;
  readonly timeoutMs?: number;
}): ExternalMcp {
  const timeoutMs = deps.timeoutMs ?? RESOLVE_TIMEOUT_MS;
  return {
    async for(kind) {
      const ids = deps.enabled().filter((server) => mcpAttachesTo(server.scope, kind)).map((server) => server.id);
      if (ids.length === 0) return NONE;
      let timer: NodeJS.Timeout | undefined;
      const late = new Promise<never>((_, reject) => (timer = setTimeout(() => reject(new ResolveTimeout()), timeoutMs)));
      try {
        const servers = await Promise.race([resolveAll(ids, deps.resolve), late]);
        // None resolved (a failed refresh, a server no longer attachable) keys the same as none enabled, so a chat isn't restarted.
        return servers.length === 0 ? NONE : { servers, fingerprint: fingerprintOf(servers), validUntil: validUntilOf(servers) };
      } catch (error) {
        // Only the failure's kind is logged: a refusal's own message could echo a credential.
        const reason = error instanceof ResolveTimeout ? 'timed out' : 'refused';
        console.error(`relay-engine: external MCP servers could not be resolved (${reason}); the session starts without them`);
        return NONE;
      } finally {
        clearTimeout(timer);
      }
    },
  };
}

/** What a session of `kind` starts with from `source`, or none when a runner was given no external MCP servers. */
export async function externalFor(source: ExternalMcp | undefined, kind: McpSessionKind): ReturnType<ExternalMcp['for']> {
  return source ? source.for(kind) : NONE;
}
