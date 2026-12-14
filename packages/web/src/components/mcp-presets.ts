import type { McpRoleScope, McpServer } from '@relay-v3/contract';

export interface McpPreset {
  readonly id: string;
  /** The catalog title. */
  readonly name: string;
  /** The Name field's initial value: short, so agents see `jira__*` rather than `jira-atlassian__*`. */
  readonly serverName: string;
  readonly monogram: string;
  readonly description: string;
  readonly url: string;
  readonly authMode: 'oauth' | 'headers';
  /** Header rows an Add starts with (`headers` presets); `secret` rows are sealed and wait for their value. */
  readonly defaultHeaders?: readonly { readonly key: string; readonly secret: boolean }[];
  /** One line of sign-in guidance shown with the preset's auth fields. */
  readonly authHint?: string;
  readonly defaultScope: McpRoleScope;
}

const preset = (id: string, name: string, serverName: string, monogram: string, description: string, url: string, auth: Pick<McpPreset, 'authMode' | 'defaultHeaders' | 'authHint'> = { authMode: 'oauth' }): McpPreset =>
  ({ id, name, serverName, monogram, description, url, ...auth, defaultScope: 'lead_and_playbooks' });

/** Official vendor-hosted Streamable HTTP MCP endpoints; all sign in with OAuth except GitHub, which takes a token header. */
export const MCP_PRESETS: readonly McpPreset[] = [
  preset('jira', 'Jira / Atlassian', 'Jira', 'Ji', 'Issues, boards and Confluence pages.', 'https://mcp.atlassian.com/v2/mcp'),
  preset('github', 'GitHub', 'GitHub', 'Gh', 'Issues, pull requests and Actions runs.', 'https://api.githubcopilot.com/mcp/', {
    // GitHub's remote MCP publishes no OAuth registration endpoint, so it signs in with a personal access token
    authMode: 'headers',
    defaultHeaders: [{ key: 'Authorization', secret: true }],
    authHint: 'Paste a GitHub personal access token as "Bearer ghp_…" (create one at github.com/settings/tokens).',
  }),
  preset('linear', 'Linear', 'Linear', 'Li', 'Issues, projects and cycles.', 'https://mcp.linear.app/mcp'),
  preset('cloudflare', 'Cloudflare', 'Cloudflare', 'Cf', 'Workers, D1, R2, KV and DNS.', 'https://mcp.cloudflare.com/mcp'),
  preset('sentry', 'Sentry', 'Sentry', 'Se', 'Errors, traces and releases.', 'https://mcp.sentry.dev/mcp'),
  preset('notion', 'Notion', 'Notion', 'No', 'Pages and databases.', 'https://mcp.notion.com/mcp'),
];

const sameEndpoint = (a: string, b: string) => a.replace(/\/+$/, '') === b.replace(/\/+$/, '');

/** The existing servers that already point at the preset's endpoint. */
export function presetServers(preset: McpPreset, servers: readonly McpServer[]): readonly McpServer[] {
  return servers.filter((server) => server.url !== null && sameEndpoint(server.url, preset.url));
}

/** How many existing servers already point at the preset's endpoint. */
export function presetAddedCount(preset: McpPreset, servers: readonly McpServer[]): number {
  return presetServers(preset, servers).length;
}
