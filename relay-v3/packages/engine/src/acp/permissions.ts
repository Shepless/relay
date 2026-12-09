// What a look-only (or Lead) session's runner may do without Relay refusing it: look, call Relay's own tools however the
// runner names them, or run a shell command: any one when the kernel holds the session read-only (`osReadOnly`, a
// Landlock sandbox), else only a diagnostic one of `fallback-shell.ts`. Every file change, every other server's MCP tool
// and every other command is refused, and the refusal says it is Relay's.
import { TOOL_REGISTRY } from '@relay-v3/contract';
import { diagnoses } from './fallback-shell';

/** The only tool kinds a look-only (or Lead) session's runner is given permission for, beside Relay's tools and diagnostics. */
const LOOKING_KINDS: readonly unknown[] = ['read', 'search', 'think', 'fetch'];
/** File-changing and command kinds: a Relay tool only when named outright (a file change never by tool name). */
const CHANGE = /^(edit|delete|move)$/i, COMMAND = /^execute$/i;
// How runners name a tool of Relay's `relay` server, as v2 measured (`src/shared/relayToolName.ts`): "relay: ask_user",
// "mcp__relay__ask_user" (Claude Code), "Run mcp_relay_ask_user" (Antigravity), "relay.ask_user", "relay/ask_user",
// and "ask_user (relay MCP Server)" (Gemini). Never a bare space or hyphen after "relay": those are commands.
const RELAY_NAMED = /^(?:(?:run|call|use|tool)[: ]\s*)?(?:mcp[_.:/ -]+)?relay(?::\s*|[_./]+)([a-z][a-z0-9_]*)(?=$|[\s(])/i;
const RELAY_NAMED_AFTER = /^([a-z][a-z0-9_]*) \(relay mcp server\)/i;
const RELAY_QUOTED /* Codex's MCP title: `mcp "relay/ask_user"` */ = /^mcp\s+"relay\/([a-z][a-z0-9_]*)"$/i;
/** Another MCP server's tool, named outright: Claude Code's `mcp__<server>__…`, Codex's `mcp "<server>/…"`. */
const MCP_TOOL_NAME = /^mcp__(.+?)__/, MCP_QUOTED = /^mcp\s+"([^"/]+)\//i;
/** What a look-only session's runner and chat are told of a refusal: Relay refused, never the owner. */
const LOOKS_ONLY_REFUSAL = 'Blocked by Relay: This session cannot edit files or run changing commands here.';

/** A tool call's input: an MCP call's names its server and tool (Antigravity's `call_mcp_tool`), a shell call's its command. */
type ToolInput = {
  readonly ServerName?: unknown; readonly serverName?: unknown; readonly ToolName?: unknown; readonly toolName?: unknown;
  readonly command?: unknown; readonly CommandLine?: unknown; readonly commandLine?: unknown; readonly cmd?: unknown;
} | null;

/** A permission request's tool call, as much of it as says what the tool is. */
export interface AskedTool {
  readonly toolCallId?: unknown;
  readonly kind?: unknown;
  readonly title?: unknown;
  readonly rawInput?: ToolInput;
  readonly args?: ToolInput;
  readonly _meta?: { readonly claudeCode?: { readonly toolName?: unknown } | null } | null;
}

const isRelayTool = (name: unknown): boolean => typeof name === 'string' && Object.hasOwn(TOOL_REGISTRY, name);

/** Whether `said` (its first line) names one of Relay's tools by one of `patterns`. */
function namesRelayTool(said: unknown, patterns: readonly RegExp[]): boolean {
  const line = typeof said === 'string' ? (said.split('\n')[0] ?? '').trim() : '';
  return patterns.some((pattern) => isRelayTool(pattern.exec(line)?.[1]));
}

/** Whether a title, whole (never a command that only starts like one), quotes an MCP call of one of Relay's tools. */
const quotesRelay = (title: unknown): boolean => typeof title === 'string' && isRelayTool(RELAY_QUOTED.exec(title.trim())?.[1]);
/** Whether an MCP call's input names Relay's server and one of its tools. */
const callsRelay = (input: ToolInput | undefined): boolean => (input?.ServerName ?? input?.serverName) === 'relay' && isRelayTool(input?.ToolName ?? input?.toolName);

// The shell command a call runs, as one line, from its input as each runner names it (v2 measured, in
// `src/runtime/acp/requests/PermissionRequests.ts`: `command`, Antigravity's `CommandLine`, `commandLine`, `cmd`): an
// argv's words, or the script of an argv's `sh -c` (`bash -lc`). Its title only when the input carries no command.
function commandOf(call: AskedTool): string {
  const fromInput = [call.rawInput, call.args].map((input) => input?.command ?? input?.CommandLine ?? input?.commandLine ?? input?.cmd);
  const said = fromInput.find((value) => value !== undefined && value !== null) ?? call.title;
  if (!Array.isArray(said)) return typeof said === 'string' ? said : '';
  const [program = '', flag = '', script] = said.map(String);
  return /^(?:\/\S*\/)?(?:ba|z)?sh$/.test(program) && /^-l?c$/.test(flag) && script !== undefined ? script : said.join(' ');
}

/** Whether a call's input or whole quoted title names one of Relay's tools: so on any kind. */
const namesRelayOutright = (call: AskedTool): boolean => callsRelay(call.rawInput) || callsRelay(call.args) || quotesRelay(call.title);

/** Whether a call names an MCP server other than Relay's: by its input, Claude Code's tool name, or Codex's quoted title. */
function callsOtherServer(call: AskedTool): boolean {
  const servers = [call.rawInput, call.args].map((input) => input?.ServerName ?? input?.serverName);
  const toolName = call._meta?.claudeCode?.toolName;
  if (typeof toolName === 'string') servers.push(MCP_TOOL_NAME.exec(toolName)?.[1]);
  if (typeof call.title === 'string') servers.push(MCP_QUOTED.exec(call.title.trim())?.[1]);
  return servers.some((server) => typeof server === 'string' && server !== '' && server !== 'relay');
}

export interface PermissionOptions {
  /**
   * True only while the session's runner runs under a kernel sandbox holding it read-only (Landlock, `sandbox/detect.ts`
   * said `unrestrictedExecute`): any shell command may then go ahead. Otherwise only `fallback-shell.ts`'s diagnostics.
   */
  readonly osReadOnly?: boolean | undefined;
}

/** Whether a shell call may go ahead: any under the kernel's read-only sandbox, else only a diagnostic one. */
const mayRun = (call: AskedTool, options: PermissionOptions): boolean => options.osReadOnly === true || diagnoses(commandOf(call));

// Why a look-only (or Lead) session's runner may not go ahead, or null when it may: a Relay tool (its ToolServer decides
// who may call it) named by input or whole quoted title on any kind, by tool name unless a file change, by title if not a
// command; a looking kind; or a shell command (any, under `osReadOnly`; else a diagnostic one). Every file change, every
// other MCP server's tool and every other command is Relay's to refuse, whatever the sandbox.
export function refusalOf(call: AskedTool, options: PermissionOptions = {}): string | null {
  if (namesRelayOutright(call)) return null;
  if (callsOtherServer(call)) return LOOKS_ONLY_REFUSAL;
  if (LOOKING_KINDS.includes(call.kind)) return null;
  if (CHANGE.test(String(call.kind))) return LOOKS_ONLY_REFUSAL;
  if (namesRelayTool(call._meta?.claudeCode?.toolName, [RELAY_NAMED])) return null;
  if (COMMAND.test(String(call.kind))) return mayRun(call, options) ? null : LOOKS_ONLY_REFUSAL;
  return namesRelayTool(call.title, [RELAY_NAMED, RELAY_NAMED_AFTER]) ? null : LOOKS_ONLY_REFUSAL;
}
