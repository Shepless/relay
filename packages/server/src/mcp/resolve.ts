// Turns the servers a project switched on into what an engine can launch: secrets unsealed and OAuth tokens fresh. Plaintext
// never leaves relay-server except in this answer.
import type { ResolvedMcpServer } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { SecretBox } from '../control/secret-box';
import { UNREADABLE } from '../control/mcp-servers';

/** Headroom asked for a token whose lifetime is unknown. */
const DEFAULT_HEADROOM_MS = 5 * 60_000;
const MAX_HEADROOM_MS = 15 * 60_000;

type Resolvable = ReturnType<GlobalStore['mcpServers']['resolvable']>[number];

/** A session lasts long, so it asks for a third of the token's lifetime as headroom, at most 15 minutes: enough for a worker that is not restarted, without refreshing (and so restarting live chats) more often than needed. */
export function sessionMinTtlMs(meta: { obtainedAt: number | null; expiresAt: number | null }): number {
  if (meta.expiresAt === null || meta.obtainedAt === null) return DEFAULT_HEADROOM_MS;
  return Math.max(0, Math.min(MAX_HEADROOM_MS, (meta.expiresAt - meta.obtainedAt) / 3));
}

export type EnsureFresh = (serverId: string, minTtlMs: number) => Promise<string | null>;

/** The enabled, attachable servers among `serverIds` for `projectId`; one that cannot be opened or signed in is left out. */
export async function resolveForProject(
  deps: { readonly store: GlobalStore; readonly box: SecretBox; readonly ensureFresh: EnsureFresh },
  projectId: string,
  serverIds: readonly string[],
): Promise<ResolvedMcpServer[]> {
  const { store } = deps;
  const resolved = await Promise.all(
    store.mcpServers.resolvable(projectId, serverIds).map(async (server) => {
      const values = openValues(deps, server);
      if (values === null) {
        store.mcpServers.recordTest(server.id, { status: 'error', toolCount: null, toolNames: [], httpKind: null, error: UNREADABLE });
        return null;
      }
      if (server.transport === 'stdio') return { transport: 'stdio', id: server.id, slug: server.slug, command: server.command ?? '', args: server.args, env: values } as const;
      const url = server.url ?? '';
      const transport = server.httpKind === 'sse' ? 'sse' : 'http';
      if (server.authMode === 'oauth') {
        const fresh = await resolveOauth(deps, server.id);
        if (fresh === null) return null;
        values.push({ name: 'Authorization', value: `Bearer ${fresh.token}` });
        return { transport, id: server.id, slug: server.slug, url, headers: values, ...(fresh.oauth ? { oauth: fresh.oauth } : {}) } as const;
      }
      return { transport, id: server.id, slug: server.slug, url, headers: values } as const;
    }),
  );
  return resolved.filter((server): server is NonNullable<typeof server> => server !== null);
}

/** Refreshes the bearer token when stale and re-reads OAuth metadata so `expiresAt` reflects any refresh that just ran. */
async function resolveOauth(
  deps: { readonly store: GlobalStore; readonly ensureFresh: EnsureFresh },
  serverId: string,
): Promise<{ token: string; oauth?: { grantedAt: number; expiresAt: number | null } } | null> {
  const before = deps.store.mcpServers.oauthMeta(serverId);
  const token = await deps.ensureFresh(serverId, sessionMinTtlMs(before ?? { obtainedAt: null, expiresAt: null }));
  if (token === null) return null;
  const after = deps.store.mcpServers.oauthMeta(serverId);
  return after && after.grantedAt !== null ? { token, oauth: { grantedAt: after.grantedAt, expiresAt: after.expiresAt } } : { token };
}

/** The server's header or env rows unsealed, or null when this host's key cannot open one. */
function openValues({ box }: { box: SecretBox }, server: Resolvable): { name: string; value: string }[] | null {
  const kind = server.transport === 'stdio' ? 'env' : 'header';
  const values: { name: string; value: string }[] = [];
  for (const row of server.secrets) {
    if (row.kind !== kind) continue;
    const value = box.open(`${server.id}:${row.kind}:${row.key}`, row.blob, row.keyVersion);
    if (value === null) return null;
    values.push({ name: row.key, value });
  }
  return values;
}
