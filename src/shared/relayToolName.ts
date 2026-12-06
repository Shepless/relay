/** The name every AI tool is given for Relay's own tool server (`Runtime`, `mcpServersFor`). */
export const RELAY_SERVER = 'relay';

// How AI tools name a tool of that server, measured: "relay: roadmap_status" and "mcp__relay__roadmap_status"
// (Claude Code, whether the tool was loaded at the start or found later with ToolSearch),
// "Run mcp_relay_roadmap_status" (Antigravity), "relay.roadmap_status" and "relay/roadmap_status" (others).
// Never a bare space or hyphen after the server's name: "relay status" and "relay-server" are commands, not tools.
const NAMED = new RegExp(`^(?:(?:run|call|use|tool)[: ]\\s*)?(?:mcp[_.:/ -]+)?${RELAY_SERVER}(?::\\s*|[_./]+)([a-z][a-z0-9_]*)(?=$|[\\s(])`, 'i');
// ("roadmap_status (relay MCP Server)", as Gemini's tools say it)
const NAMED_AFTER = new RegExp(`^([a-z][a-z0-9_]*) \\(${RELAY_SERVER} mcp server\\)`, 'i');

/** True when the AI tool says the step is a command or a change to a file: never one of Relay's tools, whatever its title. */
export function commandOrChange(toolKind: unknown): boolean {
  return typeof toolKind === 'string' && /^(edit|delete|move|execute)$/i.test(toolKind);
}

/** The name of the Relay tool a step's title or tool name says it is, however the AI tool put it; or undefined. */
export function relayToolName(said: unknown): string | undefined {
  if (typeof said !== 'string') {
    return undefined;
  }
  const line = said.split('\n')[0].trim();
  return (NAMED.exec(line) ?? NAMED_AFTER.exec(line))?.[1];
}

/** The Relay tool a step called, from its tool name and then its title; never for a command or a change to a file. */
export function relayToolOf(payload: { toolKind?: unknown; title?: unknown; runnerTool?: unknown }): string | undefined {
  return commandOrChange(payload.toolKind) ? undefined : (relayToolName(payload.runnerTool) ?? relayToolName(payload.title));
}
