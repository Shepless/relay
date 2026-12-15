// Turns the servers a project switched on into what an engine can launch: secrets unsealed and OAuth tokens fresh. Plaintext
// never leaves relay-server except in this answer.
import type { ResolvedMcpServer } from '@relay-v3/contract';
import type { GlobalStore } from '@relay-v3/storage';
import type { SecretBox } from '../control/secret-box';
import { UNREADABLE } from '../control/mcp-servers';

/** Headroom asked for a token whose lifetime is unknown. */
const DEFAULT_HEADROOM_MS = 5 * 60_000;
const MAX_HEADROOM_MS = 30 * 60_000;

type Resolvable = ReturnType<GlobalStore['mcpServers']['resolvable']>[number];

/** A session lasts long, so it asks for half the token's lifetime as headroom, at most 30 minutes: more than half would make a short-lived token look stale the moment it is issued. */
export function sessionMinTtlMs(meta: { obtainedAt: number | null; expiresAt: number | null }): number {
  if (meta.expiresAt === null || meta.obtainedAt === null) return DEFAULT_HEADROOM_MS;
  return Math.max(0, Math.min(MAX_HEADROOM_MS, (meta.expiresAt - meta.obtainedAt) / 2));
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
      if (server.authMode === 'oauth') {
        const token = await deps.ensureFresh(server.id, sessionMinTtlMs(store.mcpServers.oauthMeta(server.id) ?? { obtainedAt: null, expiresAt: null }));
        if (token === null) return null;
        values.push({ name: 'Authorization', value: `Bearer ${token}` });
      }
      return { transport: server.httpKind === 'sse' ? 'sse' : 'http', id: server.id, slug: server.slug, url, headers: values } as const;
    }),
  );
  return resolved.filter((server): server is NonNullable<typeof server> => server !== null);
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
