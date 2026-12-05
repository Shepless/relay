import type { AcpDialect } from '../acp/dialects';
import { TOOLS } from '../orchestration/tools';

/**
 * What an agent may do, as Relay sees it. This is Relay's own setting and the only one a user
 * chooses; which of an AI tool's modes goes with it is the tool's table, never the user's choice.
 *
 * - read: looks, runs commands and reports back; may not change files
 * - auto: changes files without asking
 * - ask:  each thing it wants to do is a card for the user
 */
export type Access = 'read' | 'auto' | 'ask';

/** What Relay knows about something an AI tool asks to do. */
export interface Asked {
  /** The kind of action, when the tool says: read, edit, delete, move, search, execute, think, fetch, other. */
  toolKind?: string;
  title: string;
  /** The tool's own name, when the AI tool gives it apart from the title ("mcp__relay__roadmap_status"). */
  toolName?: string;
  /** For a shell command (kind `execute`): the command line, when the AI tool gives it apart from the title. */
  command?: string;
}

/** The name every AI tool is given for Relay's own tool server (`Runtime`, `mcpServersFor`). */
export const RELAY_SERVER = 'relay';

const RELAY_TOOLS: ReadonlySet<string> = new Set(TOOLS.map((tool) => tool.name));
// How AI tools name a tool of that server, measured: "relay: roadmap_status" and "mcp__relay__roadmap_status"
// (Claude Code, whether the tool was loaded at the start or found later with ToolSearch),
// "Run mcp_relay_roadmap_status" (Antigravity), "relay.roadmap_status" and "relay/roadmap_status" (others).
const NAMED = new RegExp(`^(?:(?:run|call|use|tool)[: ]\\s*)?(?:mcp[_.:/ -]+)?${RELAY_SERVER}[_.:/ -]+([a-z][a-z0-9_]*)(?=$|[\\s(])`, 'i');
// ("roadmap_status (relay MCP Server)", as Gemini's tools say it)
const NAMED_AFTER = new RegExp(`^([a-z][a-z0-9_]*) \\(${RELAY_SERVER} mcp server\\)`, 'i');

/**
 * The tool of Relay's own server that is being asked about, when it is one. A call of one of them is never the
 * owner's to allow: who may call which, and what each refuses, is the tool server's own rule (`toolsFor`).
 * Never something the AI tool says is a command or a change to a file, whatever its title.
 */
export function relayTool(asked: Asked): string | undefined {
  if (asked.toolKind && /^(edit|delete|move|execute)$/i.test(asked.toolKind)) {
    return undefined;
  }
  for (const said of [asked.toolName, asked.title]) {
    const name = said ? (NAMED.exec(said.trim()) ?? NAMED_AFTER.exec(said.trim()))?.[1] : undefined;
    if (name && RELAY_TOOLS.has(name)) {
      return name;
    }
  }
  return undefined;
}

/** True for an action that changes files, by its kind when the tool gives one, else by how it is titled. */
export function changesFiles(asked: Asked): boolean {
  return asked.toolKind ? /^(edit|delete|move)$/i.test(asked.toolKind) : /^(edit|write|create|delete|remove|move|rename)\b/i.test(asked.title);
}

/**
 * The one rule for every permission request, whatever the tool:
 * one of Relay's own tools is allowed, at every level; otherwise a read-only agent is refused what
 * changes files and is allowed everything else (a look-only chat works in its own copy of the project);
 * an agent on auto is allowed; an agent that asks has its request shown to the user.
 */
export function decide(access: Access, asked: Asked): 'allow' | 'refuse' | 'ask' {
  if (relayTool(asked)) {
    return 'allow';
  }
  if (access === 'read') {
    return changesFiles(asked) ? 'refuse' : 'allow';
  }
  return access === 'auto' ? 'allow' : 'ask';
}

/**
 * The tool's modes that fit each level, best first, for a tool Relay has no table for: its own
 * read-only mode or the mode that asks before acting for an agent that may only read, its
 * automatic mode for auto. Never a planning mode: there an agent writes a plan and waits for it to
 * be approved instead of doing what it was asked.
 */
const USUAL: Record<Access, string[]> = { read: ['read-only', 'readonly', 'read_only', 'default'], auto: ['auto'], ask: ['default'] };

/** The mode to put a chat's tool in for a level: the first one in the tool's table that it offers; none when it offers none of them. */
export function modeFor(access: Access, dialect: Pick<AcpDialect, 'modes'>, offered: string[]): string | undefined {
  const wanted = dialect.modes?.[access] ?? USUAL[access];
  return wanted.map((id) => offered.find((candidate) => candidate.toLowerCase() === id.toLowerCase())).find(Boolean);
}
