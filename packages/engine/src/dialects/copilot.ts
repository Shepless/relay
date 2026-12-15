// GitHub Copilot's CLI over ACP (`copilot --acp`): it ignores the `mcpServers` of `session/new`, so relay-mcp and the
// owner's MCP servers reach it as a config file given at launch (`--additional-mcp-config @<file>`), which is its own
// `mcpServers` JSON. Usage is read like any ACP tool's.
import { isReservedMcpSlug, type McpConfigFile, type RelayMcpLaunch, type ResolvedMcpServer, type RunnerDialect } from '@relay-v3/contract';
import { genericAcpDialect } from './acp';

const generic = genericAcpDialect('copilot');

/** Every tool a server offers: Copilot loads none of a server's tools unless its config says which. */
const ALL_TOOLS = ['*'];

const toMap = (pairs: readonly { readonly name: string; readonly value: string }[]): Record<string, string> =>
  Object.fromEntries(pairs.map(({ name, value }) => [name, value]));

function externalEntry(server: ResolvedMcpServer): Record<string, unknown> {
  if (server.transport === 'stdio') return { type: 'local', command: server.command, args: server.args, env: toMap(server.env), tools: ALL_TOOLS };
  return { type: server.transport, url: server.url, headers: toMap(server.headers), tools: ALL_TOOLS };
}

export const copilot: RunnerDialect = {
  ...generic,
  mcpConfigFile(relayMcp: RelayMcpLaunch | null, externalMcp: readonly ResolvedMcpServer[]): McpConfigFile {
    const mcpServers: Record<string, unknown> = {};
    // An external server never shadows relay-mcp: the reserved names are dropped here as `acpMcpEntries` drops them.
    for (const server of externalMcp) if (!isReservedMcpSlug(server.slug)) mcpServers[server.slug] = externalEntry(server);
    if (relayMcp) mcpServers[relayMcp.name] = { type: 'local', command: relayMcp.command, args: relayMcp.args, env: relayMcp.env, tools: ALL_TOOLS };
    return {
      content: JSON.stringify({ mcpServers }),
      args: (path) => ['--additional-mcp-config', `@${path}`, '--allow-all-mcp-server-instructions'],
    };
  },
};
